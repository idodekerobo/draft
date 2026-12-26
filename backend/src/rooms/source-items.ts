import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ACTIVE_AGENT_RUN_STATUSES } from "draft-core/run-spec";
import { recordError } from "../errors/record-error";

interface PendingRoom {
  room_id: string;
  room_kind: "channel" | "dm";
  room_name: string | null;
  from_change_seq: number;
  through_change_seq: number;
  days: string[];
}

export interface RoomDayMessage {
  id: string;
  changeSeq: number;
  threadRootId: string | null;
  authorKind: "person" | "agent";
  /** Who wrote it, or who the agent acted for. */
  authorName: string | null;
  body: string;
  createdAt: string;
  files: string[];
}

/** Marks a line an agent wrote. The gather prompt tells synthesis what it means. */
export const AGENT_MARK = "(agent)";

function authorOf(message: RoomDayMessage): string {
  if (message.authorKind === "person") return message.authorName ?? "Former teammate";
  return message.authorName ? `Draft, for ${message.authorName} ${AGENT_MARK}` : `Draft ${AGENT_MARK}`;
}

/** One day of a room as text. A reply is indented under its thread, and shows its date when it came on a later day. */
export function renderRoomDay(title: string, day: string, messages: ReadonlyArray<RoomDayMessage>): string {
  const lines = messages.map((message) => {
    const sent = new Date(message.createdAt).toISOString();
    const time = sent.slice(0, 10) === day ? sent.slice(11, 16) : `${sent.slice(0, 10)} ${sent.slice(11, 16)}`;
    const files = message.files.map((name) => `[file: ${name}]`).join(" ");
    const indent = message.threadRootId ? "  " : "";
    const text = [message.body, files].filter(Boolean).join("\n").replaceAll("\n", `\n${indent}  `);
    return `${indent}- [${time}] ${authorOf(message)}: ${text}`;
  });
  return `# ${title}, ${day} (UTC)\n\n${lines.join("\n")}\n`;
}

async function sourceRoom(client: SupabaseClient, workspaceId: string, room: PendingRoom): Promise<number> {
  const title = room.room_kind === "channel" ? `#${room.room_name}` : `Group chat: ${room.room_name}`;
  const items = [];
  for (const day of room.days) {
    const { data, error } = await client.rpc("read_room_day", { p_room_id: room.room_id, p_day: day });
    if (error) throw error;
    const messages = data as RoomDayMessage[];
    if (messages.length === 0) continue;
    const content = renderRoomDay(title, day, messages);
    const times = messages.map((message) => message.createdAt).sort((a, b) => Date.parse(a) - Date.parse(b));
    items.push({
      day, content, title: `${title}, ${day}`,
      // The highest change in the day, so the same text always has the same version.
      version: String(Math.max(...messages.map((message) => message.changeSeq))),
      contentHash: createHash("sha256").update(content).digest("hex"),
      startedAt: times[0], occurredAt: times.at(-1),
      attendees: [...new Set(messages.flatMap((message) => (message.authorKind === "person" && message.authorName ? [message.authorName] : [])))],
    });
  }
  const { data: saved, error } = await client.rpc("commit_room_sources", {
    p_workspace_id: workspaceId, p_room_id: room.room_id, p_from_change_seq: room.from_change_seq, p_through_change_seq: room.through_change_seq, p_items: items,
  });
  if (error) throw error;
  return saved ? items.length : 0;
}

/** Turns new and edited messages in channels and group chats into source items, one per room and day. One-to-one DMs are never read. */
export async function materializeRoomSources(client: SupabaseClient, workspaceId: string): Promise<{ items: number }> {
  const { data, error } = await client.rpc("pending_room_source_days", { p_workspace_id: workspaceId });
  if (error) throw error;
  let items = 0;
  for (const room of (data ?? []) as PendingRoom[]) items += await sourceRoom(client, workspaceId, room);
  return { items };
}

/**
 * Brings room source items up to date before a synthesis run is started. It waits while a run is active, because a
 * rebuilt day replaces the item that run may still have to read. A failure is recorded and does not stop synthesis.
 */
export async function materializeRoomSourcesSafely(client: SupabaseClient, workspaceId: string): Promise<void> {
  try {
    const { data, error } = await client.from("agent_runs").select("id").eq("workspace_id", workspaceId).eq("kind", "synthesis").in("status", ACTIVE_AGENT_RUN_STATUSES).limit(1);
    if (error) throw error;
    if ((data ?? []).length === 0) await materializeRoomSources(client, workspaceId);
  } catch (error) {
    await recordError({ client, workspaceId, operation: "ingestion", code: "room_sources_failed", message: "Turning room messages into source items failed", error });
  }
}
