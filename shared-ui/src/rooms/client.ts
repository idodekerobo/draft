import type { RoomNotifyLevel } from "draft-core/push";
import type { Room, RoomFile, RoomMessage, RoomTopMessage, RoomsOverview } from "draft-core/rooms";
import type { WatchSignals } from "../live-sessions/signals";
import type { RoomFileUrls, RoomsApi } from "./types";

/** Sends one request to a path under the workspace's rooms. It throws an Error with the server's code as its message. */
export type RoomsRequest = <T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => Promise<T>;

export function createRoomsApi(request: RoomsRequest, watch: WatchSignals): RoomsApi {
  return {
    watch,
    list: () => request<RoomsOverview>("GET", ""),
    get: async (roomId) => (await request<{ room: Room }>("GET", `/${roomId}`)).room,
    create: async (input) => (await request<{ room: Room }>("POST", "", input)).room,
    older: async (roomId, beforeSeq) => (await request<{ messages: RoomTopMessage[] }>("GET", `/${roomId}/messages?before=${beforeSeq}`)).messages,
    replies: async (roomId, rootId) => (await request<{ replies: RoomMessage[] }>("GET", `/${roomId}/messages/${rootId}/replies`)).replies,
    send: async (roomId, message) => (await request<{ message: RoomMessage }>("POST", `/${roomId}/messages`, message)).message,
    edit: async (roomId, messageId, body, mentionedUserIds) => (await request<{ message: RoomMessage }>("PATCH", `/${roomId}/messages/${messageId}`, { body, mentionedUserIds })).message,
    react: async (roomId, messageId, emoji, on) => (await request<{ message: RoomMessage }>("POST", `/${roomId}/messages/${messageId}/reactions`, { emoji, on })).message,
    setNotifyLevel: async (roomId, level: RoomNotifyLevel | null) => { await request("PATCH", `/${roomId}/notify-level`, { level }); },
    markRead: async (reads) => { await request("POST", "/read", { reads }); },
    fileUrls: async (fileIds) => (await request<{ urls: Record<string, RoomFileUrls> }>("POST", "/file-urls", { fileIds })).urls,
    upload: async (roomId, file) => {
      const made = await request<{ file: RoomFile; uploadUrl: string }>("POST", `/${roomId}/files`, { name: file.name, size: file.size });
      // The bytes go straight to storage on the link the server signed.
      const stored = await fetch(made.uploadUrl, { method: "PUT", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
      if (!stored.ok) throw new Error("upload_failed");
      return (await request<{ file: RoomFile }>("POST", `/${roomId}/files/${made.file.id}/complete`, {})).file;
    },
  };
}

/** The channels a routine can be allowed to post in. */
export const draftChannels = (overview: RoomsOverview): Array<{ id: string; name: string }> =>
  overview.rooms.filter((room) => room.kind === "channel").map((room) => ({ id: room.id, name: room.name ?? "" })).sort((a, b) => a.name.localeCompare(b.name));
