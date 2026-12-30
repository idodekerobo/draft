import type { SupabaseClient } from "@supabase/supabase-js";
import { pushSettingsFrom, type RoomNotifyLevel } from "draft-core/push";
import { recordError } from "../../../../errors/record-error";
import { loadDisplayNames } from "../../../../routes/session-display-names";
import { listRooms } from "../../../../rooms/service";
import { getNeedsYou } from "../../../inbox/needs-you";
import { sendPush } from "../../../outbound/channels/push/send";
import { planPush, type PushCandidate } from "./policy";

// The newest seq already considered per person and room, so a retried post does not notify twice.
const pushed = new Map<string, number>();

interface MessageRow {
  id: string; seq: number; thread_root_id: string | null; author_kind: "person" | "agent"; author_user_id: string | null;
  body: string; mentioned_user_ids: string[]; metadata: Record<string, unknown>; created_at: string;
}

function rows<T>(result: { data: unknown; error: unknown }): T[] {
  if (result.error) throw result.error;
  return (result.data ?? []) as T[];
}

/** The app icon number: unread messages in DMs and group chats, plus Needs you items. */
async function badgeFor(client: SupabaseClient, workspaceId: string, userId: string): Promise<number> {
  const [rooms, needsYou] = await Promise.all([listRooms(client, workspaceId, userId, 0), getNeedsYou(client, workspaceId, userId)]);
  return rooms.reduce((total, room) => total + (room.kind === "dm" ? room.unread : 0), needsYou.count);
}

export async function sendRoomPushes(client: SupabaseClient, input: { workspaceId: string; roomId: string; fromSeq: number }): Promise<void> {
  const { workspaceId, roomId, fromSeq } = input;
  const room = await client.from("rooms").select("kind, name").eq("id", roomId).eq("workspace_id", workspaceId).single<{ kind: "channel" | "dm"; name: string | null }>();
  if (room.error) throw room.error;

  const found = rows<MessageRow>(await client.from("room_messages")
    .select("id, seq, thread_root_id, author_kind, author_user_id, body, mentioned_user_ids, metadata, created_at")
    .eq("room_id", roomId).gte("seq", fromSeq).is("deleted_at", null).order("seq", { ascending: false }).limit(100));
  if (!found.length) return;

  // Read access is checked now, not when the message was posted.
  const readers = rows<string>(await client.rpc("room_reader_ids", { p_room_id: roomId }));
  const members = rows<{ user_id: string; seen_through_seq: number; threads_seen: Record<string, number>; notify_level: RoomNotifyLevel | null }>(
    await client.from("room_members").select("user_id, seen_through_seq, threads_seen, notify_level").eq("room_id", roomId));
  const users = rows<{ id: string; created_at: string; push_settings: unknown }>(
    await client.from("users").select("id, created_at, push_settings").in("id", readers));

  const rootIds = [...new Set(found.flatMap((row) => (row.thread_root_id ? [row.thread_root_id] : [])))];
  const threadAuthors = rootIds.length
    ? rows<{ id: string; thread_root_id: string | null; author_user_id: string | null }>(await client.from("room_messages")
        .select("id, thread_root_id, author_user_id").eq("room_id", roomId).eq("author_kind", "person")
        .or(`id.in.(${rootIds.join(",")}),thread_root_id.in.(${rootIds.join(",")})`))
    : [];

  const names = await loadDisplayNames(client, [...new Set(found.flatMap((row) => (row.author_user_id ? [row.author_user_id] : [])))], []);
  if (!names.ok) throw names.detail;
  const authorName = (row: MessageRow) =>
    (row.author_user_id ? names.users.get(row.author_user_id) : typeof row.metadata.appName === "string" ? row.metadata.appName : null) ?? "A teammate";
  const messages: PushCandidate[] = found.map((row) => ({
    id: row.id, seq: row.seq, threadRootId: row.thread_root_id, authorKind: row.author_kind, authorUserId: row.author_user_id,
    authorName: authorName(row), body: row.body, mentionedUserIds: row.mentioned_user_ids, createdAt: row.created_at,
  }));
  const newest = found[0]!.seq;

  await Promise.all(users.map(async (user) => {
    const key = `${user.id}:${roomId}`;
    const after = pushed.get(key) ?? 0;
    pushed.set(key, Math.max(after, newest));
    const member = members.find((entry) => entry.user_id === user.id);
    const push = planPush({
      recipient: {
        userId: user.id, joinedAt: user.created_at, settings: pushSettingsFrom(user.push_settings), level: member?.notify_level ?? null,
        seenThroughSeq: member?.seen_through_seq ?? 0, threadsSeen: member?.threads_seen ?? {},
        threadRootsIn: new Set(threadAuthors.filter((entry) => entry.author_user_id === user.id).map((entry) => entry.thread_root_id ?? entry.id)),
      },
      room: { id: roomId, workspaceId, kind: room.data.kind, name: room.data.name },
      messages: messages.filter((message) => message.seq > after),
    });
    if (!push) return;
    try {
      await sendPush(client, { workspaceId, userId: user.id, push, badge: () => badgeFor(client, workspaceId, user.id) });
    } catch (error) {
      await recordError({ client, workspaceId, operation: "delivery", code: "room_push_failed", message: "Room push could not be sent", detail: { roomId, recipientUserId: user.id }, error });
    }
  }));
}
