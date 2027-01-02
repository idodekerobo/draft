import type { RoomNotifyLevel } from "draft-core/push";
import type { Room, RoomFile, RoomKind, RoomMessage, RoomRead, RoomTopMessage, RoomsOverview } from "draft-core/rooms";
import type { WatchSignals } from "../live-sessions/signals";

export interface RoomFileUrls {
  url: string;
  downloadUrl: string;
  coverUrl?: string;
}

/** What Rooms needs from the app. Web answers with fetch and desktop through its main process. Errors carry the server's code as their message. */
export interface RoomsApi {
  list(): Promise<RoomsOverview>;
  get(roomId: string): Promise<Room>;
  create(input: { kind: RoomKind; name: string | null; memberIds: string[] }): Promise<Room>;
  older(roomId: string, beforeSeq: number): Promise<RoomTopMessage[]>;
  replies(roomId: string, rootId: string): Promise<RoomMessage[]>;
  send(roomId: string, message: { id: string; body: string; threadRootId: string | null; fileIds: string[]; mentionedUserIds?: string[] }): Promise<RoomMessage>;
  edit(roomId: string, messageId: string, body: string, mentionedUserIds?: string[]): Promise<RoomMessage>;
  react(roomId: string, messageId: string, emoji: string, on: boolean): Promise<RoomMessage>;
  markRead(reads: RoomRead[]): Promise<void>;
  setNotifyLevel(roomId: string, level: RoomNotifyLevel | null): Promise<void>;
  upload(roomId: string, file: File): Promise<RoomFile>;
  fileUrls(fileIds: string[]): Promise<Record<string, RoomFileUrls>>;
  watch: WatchSignals;
}

/** A message this app is sending. It leaves the outbox when the server's copy arrives. */
export interface OutboxMessage {
  id: string;
  roomId: string;
  threadRootId: string | null;
  body: string;
  files: RoomFile[];
  createdAt: string;
  failed: boolean;
}
