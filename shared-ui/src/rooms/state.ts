import type { Room, RoomMessage, RoomRead, RoomTopMessage, RoomsOverview } from "draft-core/rooms";

/** `gap` means an earlier change was missed, so the room must be fetched again. */
export type ApplyResult = { kind: "applied"; overview: RoomsOverview } | { kind: "stale" } | { kind: "gap" };

const isOwn = (message: RoomMessage, viewerId: string) => message.authorKind === "person" && message.authorUserId === viewerId;

const asTop = (message: RoomMessage, viewerId: string): RoomTopMessage => ({ ...message, replyCount: 0, newReplies: 0, lastReplyAt: null, inThread: isOwn(message, viewerId) });

export const replaceRoom = (overview: RoomsOverview, roomId: string, change: (room: Room) => Room): RoomsOverview => ({
  ...overview,
  rooms: overview.rooms.map((room) => (room.id === roomId ? change(room) : room)),
});

/** Adds one message or edit, from a live update or from the server's answer to a send. Each change is counted once, in order. */
export function applyMessage(overview: RoomsOverview, message: RoomMessage, viewerId: string): ApplyResult {
  const room = overview.rooms.find((entry) => entry.id === message.roomId);
  if (!room) return { kind: "gap" };
  if (message.changeSeq <= room.lastChangeSeq) return { kind: "stale" };
  if (message.changeSeq !== room.lastChangeSeq + 1) return { kind: "gap" };

  const isNew = message.seq > room.lastSeq;
  const own = isOwn(message, viewerId);
  const next: Room = { ...room, lastChangeSeq: message.changeSeq, ...(isNew ? { lastSeq: message.seq, lastMessageAt: message.createdAt } : {}) };

  if (isNew && !own && message.mentionedUserIds?.includes(viewerId)) next.hasMention = true;

  if (!isNew) {
    next.messages = room.messages.map((entry) => (entry.id === message.id ? { ...entry, ...message } : entry));
  } else if (message.threadRootId === null) {
    next.messages = [...room.messages, asTop(message, viewerId)];
    if (!own) next.unread = room.unread + 1;
  } else {
    next.messages = room.messages.map((entry) => {
      if (entry.id !== message.threadRootId) return entry;
      if (!own && entry.inThread) next.hasThreadNews = true;
      return { ...entry, replyCount: entry.replyCount + 1, newReplies: entry.newReplies + (own ? 0 : 1), lastReplyAt: message.createdAt, inThread: entry.inThread || own };
    });
  }
  return { kind: "applied", overview: replaceRoom(overview, room.id, () => next) };
}

/** Puts a freshly fetched room in place. Older pages already on screen are kept when nothing is missing between them and the new page. */
export function mergeRoom(overview: RoomsOverview, fresh: Room): RoomsOverview {
  const held = overview.rooms.find((room) => room.id === fresh.id);
  if (!held) return { ...overview, rooms: [...overview.rooms, fresh] };
  // A live update that landed while the request was in flight is newer than its answer.
  if (held.lastChangeSeq > fresh.lastChangeSeq) return overview;
  const first = fresh.messages[0]?.seq;
  const joins = first !== undefined && held.messages.some((message) => message.seq >= first);
  const older = joins ? held.messages.filter((message) => message.seq < first) : [];
  return replaceRoom(overview, fresh.id, () => ({
    ...fresh, messages: [...older, ...fresh.messages],
    // A read this app has not saved yet must not come back as unread.
    ...(held.seenThroughSeq > fresh.seenThroughSeq && held.seenThroughSeq >= fresh.lastSeq ? { seenThroughSeq: held.seenThroughSeq, unread: 0 } : {}),
  }));
}

export const mergeOverview = (held: RoomsOverview | undefined, fresh: RoomsOverview): RoomsOverview =>
  held ? { people: fresh.people, rooms: fresh.rooms.map((room) => mergeRoom(held, room).rooms.find((entry) => entry.id === room.id)!) } : fresh;

export const prependOlder = (overview: RoomsOverview, roomId: string, page: RoomTopMessage[]): RoomsOverview =>
  replaceRoom(overview, roomId, (room) => {
    const known = new Set(room.messages.map((message) => message.id));
    return { ...room, messages: [...page.filter((message) => !known.has(message.id)), ...room.messages] };
  });

/** Moves read positions forward, for this app's own reads and for reads made on the person's other devices. */
export function applyReads(overview: RoomsOverview, reads: RoomRead[], viewerId: string): RoomsOverview {
  return reads.reduce((current, read) => replaceRoom(current, read.roomId, (room) => {
    if (read.threadRootId) {
      const messages = room.messages.map((message) => (message.id === read.threadRootId ? { ...message, newReplies: 0 } : message));
      const hasThreadNews = messages.some((message) => message.inThread && message.newReplies > 0);
      return { ...room, messages, hasThreadNews, hasMention: room.hasMention && (hasThreadNews || room.seenThroughSeq < room.lastSeq) };
    }
    if (read.seq <= room.seenThroughSeq) return room;
    const unread = room.messages.filter((message) => message.seq > read.seq && !isOwn(message, viewerId)).length;
    return { ...room, seenThroughSeq: read.seq, unread: Math.min(room.unread, unread), hasMention: room.hasMention && (room.hasThreadNews || read.seq < room.lastSeq) };
  }), overview);
}

/** A thread with one change applied: a new reply at the end, or an edit in place. */
export function applyReply(replies: RoomMessage[], message: RoomMessage): RoomMessage[] {
  const held = replies.find((reply) => reply.id === message.id);
  if (!held) return [...replies, message].sort((a, b) => a.seq - b.seq);
  return held.changeSeq >= message.changeSeq ? replies : replies.map((reply) => (reply.id === message.id ? message : reply));
}
