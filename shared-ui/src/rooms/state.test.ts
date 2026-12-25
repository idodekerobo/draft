import { describe, expect, it } from "bun:test";
import type { Room, RoomMessage, RoomsOverview } from "draft-core/rooms";
import { applyMessage, applyReads, applyReply, mergeRoom } from "./state";
import { loadFileUrls } from "./file-urls";
import type { RoomsApi } from "./types";

const ME = "me";
const message = (seq: number, over: Partial<RoomMessage> = {}): RoomMessage => ({
  id: `m${seq}`, roomId: "r", seq, changeSeq: seq, authorKind: "person", authorUserId: "other", agentRunId: null, threadRootId: null,
  body: `text ${seq}`, metadata: {}, createdAt: "2026-12-24T10:00:00Z", editedAt: null, files: [], ...over,
});
const room = (over: Partial<Room> = {}): Room => ({
  id: "r", kind: "channel", name: "general", memberIds: [], createdAt: "", lastSeq: 0, lastChangeSeq: 0, lastMessageAt: null, seenThroughSeq: 0, unread: 0, hasThreadNews: false, messages: [], ...over,
});
const start: RoomsOverview = { rooms: [room()], people: [] };
function play(messages: RoomMessage[], from = start): Room {
  return messages.reduce((held, next) => {
    const result = applyMessage(held, next, ME);
    if (result.kind !== "applied") throw new Error(result.kind);
    return result.overview;
  }, from).rooms[0]!;
}
const top = (seq: number) => play([message(1)]).messages[0]! && { ...play([message(1)]).messages[0]!, id: `m${seq}`, seq, changeSeq: seq };

describe("applyMessage", () => {
  it("counts top-level messages as unread and replies only on their thread", () => {
    const topLevel = Array.from({ length: 10 }, (_, index) => message(index + 1));
    const replies = Array.from({ length: 22 }, (_, index) => message(index + 11, { threadRootId: "m1" }));
    const result = play([...topLevel, ...replies]);
    expect(result.unread).toBe(10);
    expect(result.messages).toHaveLength(10);
    expect(result.messages[0]).toMatchObject({ replyCount: 22, newReplies: 22 });
    expect(result.hasThreadNews).toBe(false);
  });

  it("marks thread news only when the reader is in the thread, and never for their own messages", () => {
    expect(play([message(1, { authorUserId: ME }), message(2, { threadRootId: "m1" })]).hasThreadNews).toBe(true);
    const mine = play([message(1, { authorUserId: ME }), message(2, { threadRootId: "m1", authorUserId: ME })]);
    expect(mine).toMatchObject({ unread: 0, hasThreadNews: false });
  });

  it("applies the same message once and reports a missed one", () => {
    const overview = { rooms: [play([message(1)])], people: [] };
    expect(applyMessage(overview, message(1), ME).kind).toBe("stale");
    expect(applyMessage(overview, message(3), ME).kind).toBe("gap");
  });

  it("applies an edit in place without making the room unread", () => {
    const result = play([message(1), message(2), message(1, { changeSeq: 3, body: "fixed", editedAt: "now" })]);
    expect(result.messages.map((entry) => entry.body)).toEqual(["fixed", "text 2"]);
    expect(result).toMatchObject({ unread: 2, lastSeq: 2, lastChangeSeq: 3 });
  });
});

describe("mergeRoom", () => {
  it("keeps older pages when the new page joins them, and drops them when messages are missing between", () => {
    const held = { rooms: [room({ messages: [top(1), top(2), top(3)], lastSeq: 3, lastChangeSeq: 3 })], people: [] };
    expect(mergeRoom(held, room({ messages: [top(3), top(4)], lastSeq: 4, lastChangeSeq: 4 })).rooms[0]!.messages.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(mergeRoom(held, room({ messages: [top(8), top(9)], lastSeq: 9, lastChangeSeq: 9 })).rooms[0]!.messages.map((entry) => entry.seq)).toEqual([8, 9]);
  });

  it("does not go back to an answer older than a live update, or bring back unread that was just read", () => {
    const held = { rooms: [room({ messages: [top(1)], lastSeq: 5, lastChangeSeq: 5, seenThroughSeq: 5 })], people: [] };
    expect(mergeRoom(held, room({ lastSeq: 4, lastChangeSeq: 4 }))).toBe(held);
    expect(mergeRoom(held, room({ lastSeq: 5, lastChangeSeq: 6, unread: 3 })).rooms[0]!.unread).toBe(0);
  });
});

it("reading a room clears its count, and reading a thread clears its replies", () => {
  const overview = { rooms: [play([message(1, { authorUserId: ME }), message(2), message(3, { threadRootId: "m1" })])], people: [] };
  const read = applyReads(overview, [{ roomId: "r", seq: 3 }], ME).rooms[0]!;
  expect(read).toMatchObject({ unread: 0, hasThreadNews: true });
  expect(applyReads(overview, [{ roomId: "r", threadRootId: "m1", seq: 3 }], ME).rooms[0]).toMatchObject({ unread: 1, hasThreadNews: false });
});

it("keeps the newest copy of a reply, whichever order they arrive in", () => {
  const edited = message(2, { changeSeq: 5, body: "new" });
  expect(applyReply([edited], message(2, { changeSeq: 2 }))[0]!.body).toBe("new");
  expect(applyReply([message(2)], edited)[0]!.body).toBe("new");
});

it("asks for the links of many files in one request", async () => {
  const asked: string[][] = [];
  const api = { fileUrls: async (ids: string[]) => { asked.push(ids); return { a: { url: "A", downloadUrl: "A" } }; } } as unknown as RoomsApi;
  const [a, b] = await Promise.allSettled([loadFileUrls(api, "a"), loadFileUrls(api, "b")]);
  expect(asked).toEqual([["a", "b"]]);
  expect(a).toMatchObject({ status: "fulfilled", value: { url: "A" } });
  expect(b.status).toBe("rejected");
});
