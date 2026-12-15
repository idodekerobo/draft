import { describe, expect, it } from "bun:test";
import { decodeStreamMessage } from "./stream-transport";

describe("decodeStreamMessage", () => {
  it("accepts a versioned event batch and a range-only batch", () => {
    expect(decodeStreamMessage("events", { v: 1, from_seq: 2, to_seq: 3, events: [{ seq: 3 }] })).toMatchObject({ kind: "events", from_seq: 2, to_seq: 3 });
    expect(decodeStreamMessage("events", { v: 1, from_seq: 2, to_seq: 3 })).toEqual({ kind: "events", from_seq: 2, to_seq: 3 });
  });
  it("keeps old pings compatible and rejects bad ranges", () => {
    expect(decodeStreamMessage("events", { seq: 9 })).toEqual({ kind: "ping", seq: 9 });
    expect(decodeStreamMessage("events", { v: 1, from_seq: 5, to_seq: 3, events: [] })).toEqual({ kind: "ping" });
    expect(decodeStreamMessage("events", { v: 1, from_seq: 2, to_seq: 3, events: [{ seq: 4 }] })).toEqual({ kind: "ping" });
    expect(decodeStreamMessage("session", { v: 2, session: {} })).toEqual({ kind: "ping" });
  });
});
