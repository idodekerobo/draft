import { describe, expect, it } from "bun:test";
import { materializeRoomSources, materializeRoomSourcesSafely, renderRoomDay, type RoomDayMessage } from "../../rooms/source-items";
import { fakeClient, fakeDb } from "../routines/fake-client";

const WS = "11111111-1111-4111-8111-111111111111";
const message = (overrides: Partial<RoomDayMessage>): RoomDayMessage => ({ id: "m1", changeSeq: 1, threadRootId: null, authorKind: "person", authorName: "Ana", body: "Hello", createdAt: "2026-12-26T09:05:00+00:00", files: [], ...overrides });
const pending = { room_id: "r1", room_kind: "channel", room_name: "general", from_change_seq: 0, through_change_seq: 4, days: ["2026-12-26"] };

describe("a day of a room as text", () => {
  it("keeps a thread together, dates a late reply, and marks what an agent wrote", () => {
    expect(renderRoomDay("#general", "2026-12-26", [
      message({ body: "Ship Friday?\nOr Monday?" }),
      message({ threadRootId: "m1", authorName: "Bo", body: "Monday", createdAt: "2026-12-27T10:00:00+00:00" }),
      message({ authorKind: "agent", authorName: "Ana", body: "Noted" }),
      message({ authorKind: "agent", authorName: null, body: "", files: ["update.mp4"] }),
      message({ authorName: null, body: "Bye" }),
    ])).toBe([
      "# #general, 2026-12-26 (UTC)", "",
      "- [09:05] Ana: Ship Friday?", "  Or Monday?",
      "  - [2026-12-27 10:00] Bo: Monday",
      "- [09:05] Draft, for Ana (agent): Noted",
      "- [09:05] Draft (agent): [file: update.mp4]",
      "- [09:05] Former teammate: Bye", "",
    ].join("\n"));
  });
});

describe("turning rooms into source items", () => {
  const db = (rows: unknown[], agentRuns: Array<Record<string, unknown>> = []) => fakeDb({ agent_runs: agentRuns, errors: [] }, { rpcs: {
    pending_room_source_days: () => ({ data: rows, error: null }),
    read_room_day: () => ({ data: [message({ changeSeq: 2 }), message({ changeSeq: 4, authorName: "Bo" })], error: null }),
    commit_room_sources: () => ({ data: true, error: null }),
  } });

  it("saves one item for the day, with the highest change as its version", async () => {
    const fake = db([pending]);
    expect(await materializeRoomSources(fakeClient(fake), WS)).toEqual({ items: 1 });
    expect(fake.rpcCalls.at(-1)).toMatchObject({ name: "commit_room_sources", args: {
      p_from_change_seq: 0, p_through_change_seq: 4, p_items: [{ day: "2026-12-26", version: "4", title: "#general, 2026-12-26", attendees: ["Ana", "Bo"] }],
    } });
  });

  it("moves the position without an item when only an agent posted", async () => {
    const fake = db([{ ...pending, days: [] }]);
    expect(await materializeRoomSources(fakeClient(fake), WS)).toEqual({ items: 0 });
    expect(fake.rpcCalls.at(-1)).toMatchObject({ name: "commit_room_sources", args: { p_items: [] } });
  });

  it("waits while a synthesis run is active", async () => {
    const fake = db([pending], [{ id: "run", workspace_id: WS, kind: "synthesis", status: "running" }]);
    await materializeRoomSourcesSafely(fakeClient(fake), WS);
    expect(fake.rpcCalls).toEqual([]);
  });
});
