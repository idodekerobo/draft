import { ATTACHMENT_EXTENSIONS, ATTACHMENT_IMAGE_TYPES, attachmentExtension } from "./live-sessions";
import type { RoomNotifyLevel } from "./push";

/** The same number as the `room-files` bucket's `file_size_limit`. */
export const MAX_ROOM_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES_PER_ROOM_MESSAGE = 10;
export const MAX_ROOM_MESSAGE_CHARS = 20_000;
export const MAX_ROOM_NAME_CHARS = 80;
export const ROOM_PAGE_SIZE = 40;
export const MAX_MENTIONS_PER_MESSAGE = 50;
/** The same number as in `post_room_message`, which refuses a reply after this many. */
export const MAX_REPLIES_PER_THREAD = 500;

export const ROOM_VIDEO_TYPE = "video/mp4";
export const ROOM_FILE_EXTENSIONS: readonly string[] = [...ATTACHMENT_EXTENSIONS, "mp4"];
export const roomFileExtensionAllowed = (name: string): boolean => ROOM_FILE_EXTENSIONS.includes(attachmentExtension(name) ?? "");

export type RoomFileKind = "image" | "video" | "file";
export const roomFileKind = (mime: string | null): RoomFileKind =>
  mime === ROOM_VIDEO_TYPE ? "video" : (ATTACHMENT_IMAGE_TYPES as readonly string[]).includes(mime ?? "") ? "image" : "file";

/** Events on a person's own topic. */
export const ROOM_EVENTS = { message: "room.message", created: "room.created", read: "room.read" } as const;
export const userTopic = (userId: string): string => `signals:user:${userId}`;

export type RoomKind = "channel" | "dm";

export interface ShortSource {
  type: string;
  id: string;
  title: string;
}

/** What `metadata` holds when `type` is "short". */
export interface ShortMetadata {
  type: "short";
  title: string;
  summary: string;
  script: string;
  durationSeconds: number;
  sources: ShortSource[];
  hasCover?: boolean;
}

export interface RoomFile {
  id: string;
  name: string;
  mime: string | null;
  sizeBytes: number;
  metadata: Record<string, unknown>;
}

export function shortOf(file: RoomFile): ShortMetadata | null {
  return file.metadata.type === "short" && typeof file.metadata.title === "string" ? (file.metadata as unknown as ShortMetadata) : null;
}

/** One emoji on a message and who added it. An agent's is kept apart from the person it acts for. */
export interface RoomReaction {
  emoji: string;
  userIds: string[];
  agentUserIds: string[];
}

/** Offered first wherever a person reacts. */
export const QUICK_REACTIONS: readonly string[] = ["👍", "👀", "✅", "❤️", "😂", "🎉"];

/** A message as the API and live updates send it. */
export interface RoomMessage {
  id: string;
  roomId: string;
  seq: number;
  changeSeq: number;
  authorKind: "person" | "agent";
  /** Who wrote it, or who the agent acted for. */
  authorUserId: string | null;
  agentRunId: string | null;
  threadRootId: string | null;
  body: string;
  /** People picked with `@`. Missing from an older backend. */
  mentionedUserIds?: string[];
  /** In the order first used. Missing from an older backend. */
  reactions?: RoomReaction[];
  metadata: Record<string, unknown>;
  createdAt: string;
  editedAt: string | null;
  files: RoomFile[];
}

/** The outside app that posted a message no person or Draft run wrote, or null. */
export const appNameOf = (message: Pick<RoomMessage, "authorKind" | "authorUserId" | "metadata">): string | null =>
  message.authorKind === "agent" && !message.authorUserId && typeof message.metadata.appName === "string" ? message.metadata.appName : null;

/** A live webhook as the apps and agents see it. The secret is never part of it. */
export interface RoomWebhookSummary {
  id: string;
  name: string;
  roomId: string;
  channel: string;
  url: string;
  createdBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

/** What creating a webhook returns. The secret cannot be read again. */
export interface CreatedRoomWebhook {
  id: string;
  name: string;
  channel: string;
  url: string;
  secret: string;
}

/** A top-level message with what this reader needs to know about its replies. */
export interface RoomTopMessage extends RoomMessage {
  replyCount: number;
  newReplies: number;
  lastReplyAt: string | null;
  /** The reader started the thread or replied in it. */
  inThread: boolean;
}

export interface Room {
  id: string;
  kind: RoomKind;
  /** Null only for a one-to-one DM. */
  name: string | null;
  /** Empty for a channel: everyone in the workspace is in it. */
  memberIds: string[];
  createdAt: string;
  lastSeq: number;
  lastChangeSeq: number;
  lastMessageAt: string | null;
  seenThroughSeq: number;
  unread: number;
  hasThreadNews: boolean;
  /** Something unread here mentions the reader. */
  hasMention?: boolean;
  /** The reader's push choice for this room. Null follows their settings. */
  notifyLevel?: RoomNotifyLevel | null;
  /** The newest top-level messages, oldest first. */
  messages: RoomTopMessage[];
}

export interface RoomPerson {
  id: string;
  name: string;
}

export interface RoomsOverview {
  rooms: Room[];
  people: RoomPerson[];
}

/** One saved read position: of a room, or of a thread when `threadRootId` is set. */
export interface RoomRead {
  roomId: string;
  threadRootId?: string;
  seq: number;
}

export const ROOM_ERRORS = {
  room_not_found: 404,
  message_not_found: 404,
  thread_not_found: 404,
  file_not_found: 404,
  member_not_found: 404,
  webhook_not_found: 404,
  room_archived: 409,
  thread_full: 409,
  message_id_taken: 409,
  reaction_limit: 409,
  name_taken: 409,
  file_not_ready: 409,
  name_required: 400,
  members_required: 400,
  message_empty: 400,
  too_many_files: 400,
} as const;
export type RoomErrorCode = keyof typeof ROOM_ERRORS;

/** What a room is called for this reader. A one-to-one DM has the other person's name. */
export function roomTitle(room: Pick<Room, "kind" | "name" | "memberIds">, viewerId: string, nameOf: (userId: string) => string): string {
  if (room.name) return room.name;
  const other = room.memberIds.find((id) => id !== viewerId);
  return other ? nameOf(other) : "Direct message";
}

/** Who an `@` can pick here: everyone for a channel, the members for a group chat or DM. Never yourself. */
export const mentionable = (room: Pick<Room, "kind" | "memberIds">, people: readonly RoomPerson[], viewerId: string): RoomPerson[] =>
  people.filter((person) => person.id !== viewerId && (room.kind === "channel" || room.memberIds.includes(person.id)));

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The people written as `@Full Name` outside code. The server drops anyone who cannot read the room. */
export function mentionedIds(body: string, people: readonly RoomPerson[]): string[] {
  let text = body.replace(/```[\s\S]*?```|`[^`\n]*`/g, " ");
  const found = new Set<string>();
  // Longest first, so "@Sam Lee" is not also read as "@Sam".
  for (const name of [...new Set(people.map((person) => person.name))].sort((a, b) => b.length - a.length)) {
    const written = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escapeRegex(name)}(?![\\p{L}\\p{N}_])`, "giu");
    if (!written.test(text)) continue;
    text = text.replace(written, "$1 ");
    for (const person of people) if (person.name === name) found.add(person.id);
  }
  return [...found].slice(0, MAX_MENTIONS_PER_MESSAGE);
}

/** The `@` being typed just before the caret, or null. One space is allowed, for a first and last name. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const match = /(^|\s)@([^\s@]*(?: [^\s@]*)?)$/.exec(text.slice(0, caret));
  return match ? { start: caret - match[2]!.length - 1, query: match[2]! } : null;
}

/** People whose name, or any part of it, starts with what was typed. */
export function matchingPeople(people: readonly RoomPerson[], query: string, limit = 6): RoomPerson[] {
  const typed = query.toLowerCase();
  return people.filter((person) => {
    const name = person.name.toLowerCase();
    return name.startsWith(typed) || name.split(/\s+/).some((part) => part.startsWith(typed));
  }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit);
}
