import type { SupabaseClient } from "@supabase/supabase-js";
import type { RoomNotifyLevel } from "draft-core/push";
import { MAX_REPLIES_PER_THREAD, ROOM_ERRORS, ROOM_PAGE_SIZE, type Room, type RoomErrorCode, type RoomKind, type RoomMessage, type RoomReaction, type RoomRead, type RoomTopMessage } from "draft-core/rooms";
import { queueRoomPush } from "../notify/senders/product/room-push/schedule";

/** A refusal the person or agent can act on, such as a room they may not read. */
export class RoomError extends Error {
  constructor(readonly code: RoomErrorCode) {
    super(code);
    this.name = "RoomError";
  }
}

function raise(error: { message: string }): never {
  const code = (Object.keys(ROOM_ERRORS) as RoomErrorCode[]).find((known) => error.message === known);
  throw code ? new RoomError(code) : error;
}

async function call<T>(client: SupabaseClient, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await client.rpc(name, args);
  if (error) raise(error);
  return data as T;
}

/** Every room the person may read, with its newest messages. */
export const listRooms = (client: SupabaseClient, workspaceId: string, userId: string, messages = ROOM_PAGE_SIZE): Promise<Room[]> =>
  call(client, "list_rooms", { p_workspace_id: workspaceId, p_user_id: userId, p_messages: messages });

export async function getRoom(client: SupabaseClient, workspaceId: string, userId: string, roomId: string, messages = ROOM_PAGE_SIZE): Promise<Room> {
  const [room] = await call<Room[]>(client, "list_rooms", { p_workspace_id: workspaceId, p_user_id: userId, p_messages: messages, p_room_id: roomId });
  if (!room) throw new RoomError("room_not_found");
  return room;
}

/** Throws unless the person may read the room and it belongs to the workspace. */
export async function assertRoomReader(client: SupabaseClient, workspaceId: string, userId: string, roomId: string): Promise<void> {
  const [room, readers] = await Promise.all([
    client.from("rooms").select("id").eq("id", roomId).eq("workspace_id", workspaceId).maybeSingle(),
    client.rpc("room_reader_ids", { p_room_id: roomId }),
  ]);
  if (room.error) throw room.error;
  if (readers.error) throw readers.error;
  if (!room.data || !((readers.data ?? []) as string[]).includes(userId)) throw new RoomError("room_not_found");
}

export async function createRoom(client: SupabaseClient, input: { workspaceId: string; userId: string; kind: RoomKind; name: string | null; memberIds: string[] }): Promise<{ room: Room; created: boolean }> {
  const made = await call<{ id: string; created: boolean }>(client, "create_room", {
    p_workspace_id: input.workspaceId, p_kind: input.kind, p_name: input.name, p_created_by: input.userId, p_member_ids: input.memberIds,
  });
  return { room: await getRoom(client, input.workspaceId, input.userId, made.id), created: made.created };
}

export async function readMessages(client: SupabaseClient, input: { workspaceId: string; userId: string; roomId: string; beforeSeq?: number; limit?: number }): Promise<RoomTopMessage[]> {
  await assertRoomReader(client, input.workspaceId, input.userId, input.roomId);
  return call(client, "room_page", { p_room_id: input.roomId, p_user_id: input.userId, p_before_seq: input.beforeSeq ?? null, p_limit: input.limit ?? ROOM_PAGE_SIZE });
}

const MESSAGE_COLUMNS =
  "id, room_id, seq, change_seq, author_kind, author_user_id, agent_run_id, thread_root_id, body, mentioned_user_ids, reactions, metadata, created_at, edited_at, room_files(id, name, mime, size_bytes, metadata, position)";

interface MessageRow {
  id: string; room_id: string; seq: number; change_seq: number; author_kind: "person" | "agent"; author_user_id: string | null; agent_run_id: string | null;
  thread_root_id: string | null; body: string; mentioned_user_ids: string[]; reactions: RoomReaction[]; metadata: Record<string, unknown>; created_at: string; edited_at: string | null;
  room_files: Array<{ id: string; name: string; mime: string | null; size_bytes: number; metadata: Record<string, unknown>; position: number }>;
}

/** The storage path of a cover never leaves the backend; the app learns only that there is one. */
export function publicFileMetadata({ coverPath, ...metadata }: Record<string, unknown>): Record<string, unknown> {
  return coverPath ? { ...metadata, hasCover: true } : metadata;
}

const toMessage = (row: MessageRow): RoomMessage => ({
  id: row.id, roomId: row.room_id, seq: row.seq, changeSeq: row.change_seq, authorKind: row.author_kind, authorUserId: row.author_user_id,
  agentRunId: row.agent_run_id, threadRootId: row.thread_root_id, body: row.body, mentionedUserIds: row.mentioned_user_ids, reactions: row.reactions, metadata: row.metadata, createdAt: row.created_at, editedAt: row.edited_at,
  files: [...row.room_files].sort((a, b) => a.position - b.position)
    .map((file) => ({ id: file.id, name: file.name, mime: file.mime, sizeBytes: file.size_bytes, metadata: publicFileMetadata(file.metadata) })),
});

/** The replies of one thread, oldest first. */
export async function readThread(client: SupabaseClient, input: { workspaceId: string; userId: string; roomId: string; rootId: string }): Promise<RoomMessage[]> {
  await assertRoomReader(client, input.workspaceId, input.userId, input.roomId);
  const { data, error } = await client.from("room_messages").select(MESSAGE_COLUMNS)
    .eq("room_id", input.roomId).eq("thread_root_id", input.rootId).is("deleted_at", null).order("seq").limit(MAX_REPLIES_PER_THREAD);
  if (error) throw error;
  return (data as unknown as MessageRow[]).map(toMessage);
}

/** Every post goes through here, so people, agents and webhooks all notify by the same rules. */
export async function postMessage(client: SupabaseClient, input: {
  id: string; workspaceId: string; roomId: string; authorKind: "person" | "agent"; authorUserId: string | null; agentRunId?: string | null;
  threadRootId?: string | null; body: string; fileIds?: string[]; metadata?: Record<string, unknown>; mentionedUserIds?: string[];
}): Promise<RoomMessage> {
  const message = await call<RoomMessage>(client, "post_room_message", {
    p_id: input.id, p_room_id: input.roomId, p_workspace_id: input.workspaceId, p_author_kind: input.authorKind, p_author_user_id: input.authorUserId,
    p_agent_run_id: input.agentRunId ?? null, p_thread_root_id: input.threadRootId ?? null, p_body: input.body, p_metadata: input.metadata ?? {}, p_file_ids: input.fileIds ?? [],
    ...(input.mentionedUserIds?.length ? { p_mentioned_user_ids: input.mentionedUserIds } : {}),
  });
  queueRoomPush(client, input.workspaceId, message);
  return message;
}

export const editMessage = (client: SupabaseClient, input: { roomId: string; messageId: string; userId: string; body: string; mentionedUserIds?: string[] }): Promise<RoomMessage> =>
  call(client, "edit_room_message", {
    p_message_id: input.messageId, p_room_id: input.roomId, p_user_id: input.userId, p_body: input.body,
    ...(input.mentionedUserIds ? { p_mentioned_user_ids: input.mentionedUserIds } : {}),
  });

/** Adds or removes an emoji for a person, or for the agent that acts for them. No push and no unread mark. */
export const setReaction = (client: SupabaseClient, input: { roomId: string; messageId: string; userId: string; actorKind: "person" | "agent"; emoji: string; on: boolean }): Promise<RoomMessage> =>
  call(client, "set_room_message_reaction", {
    p_message_id: input.messageId, p_room_id: input.roomId, p_user_id: input.userId, p_emoji: input.emoji, p_on: input.on, p_actor_kind: input.actorKind,
  });

export const setRoomNotifyLevel = (client: SupabaseClient, input: { workspaceId: string; userId: string; roomId: string; level: RoomNotifyLevel | null }): Promise<void> =>
  call(client, "set_room_notify_level", { p_workspace_id: input.workspaceId, p_room_id: input.roomId, p_user_id: input.userId, p_level: input.level });

export const markRead = (client: SupabaseClient, input: { workspaceId: string; userId: string; reads: RoomRead[] }): Promise<void> =>
  call(client, "mark_rooms_read", { p_workspace_id: input.workspaceId, p_user_id: input.userId, p_reads: input.reads });

/** Everyone in the workspace who is not disabled. */
export async function workspacePeople(client: SupabaseClient, workspaceId: string): Promise<Array<{ id: string; name: string }>> {
  const { data: workspace, error } = await client.from("workspaces").select("team_id, organization_id").eq("id", workspaceId).single<{ team_id: string; organization_id: string }>();
  if (error) throw error;
  const { data, error: usersError } = await client.from("users").select("id, display_name, email")
    .eq("primary_team_id", workspace.team_id).eq("organization_id", workspace.organization_id).neq("status", "disabled");
  if (usersError) throw usersError;
  return (data as Array<{ id: string; display_name: string | null; email: string }>).map((user) => ({ id: user.id, name: user.display_name ?? user.email }));
}
