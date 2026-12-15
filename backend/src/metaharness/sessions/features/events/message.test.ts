import { describe, expect, it } from "bun:test";
import type { LiveSessionEvent } from "draft-core/live-sessions";

import { PUSH_BUDGET_BYTES, eventsMessage, nameEvents } from "./message";

const event = (seq: number, kind: string, payload: Record<string, unknown>) => ({ seq, source_id: `s${seq}`, kind, payload, created_at: "2026-12-15T00:00:00Z" }) as unknown as LiveSessionEvent;

describe("eventsMessage", () => {
  it("carries the events when they fit", () => {
    const events = [event(3, "assistant_text", { text: "hi" })];
    expect(eventsMessage(2, 3, events)).toEqual({ v: 1, from_seq: 2, to_seq: 3, events });
  });

  it("measures UTF-8 bytes, not characters", () => {
    const text = "界".repeat(Math.ceil(PUSH_BUDGET_BYTES / 3));
    expect(text.length).toBeLessThan(PUSH_BUDGET_BYTES);
    expect(eventsMessage(2, 3, [event(3, "assistant_text", { text })])).toEqual({ v: 1, from_seq: 2, to_seq: 3 });
  });
});

describe("nameEvents", () => {
  it("adds the author and files of a turn and leaves other events alone", () => {
    const events = [event(1, "user_message", {}), event(2, "assistant_text", {})];
    const attachments = [{ id: "f1" }] as never;
    const named = nameEvents(
      events,
      { ok: true, bySeq: new Map([[1, "u1"]]), sourceBySeq: new Map() },
      { ok: true, bySeq: new Map([[1, attachments]]) },
      new Map([["u1", "Ada"]]),
    );
    expect(named).toEqual([{ ...events[0], attachments, author_user_id: "u1", author_name: "Ada" } as never, events[1]]);
  });

  it("names a message Draft wrote as Draft", () => {
    const source = { type: "watch_result", childSessionId: "c1" } as const;
    const named = nameEvents([event(1, "user_message", {})], { ok: true, bySeq: new Map([[1, "u1"]]), sourceBySeq: new Map([[1, source]]) }, { ok: true, bySeq: new Map() }, new Map([["u1", "Ada"]]));
    expect(named[0]).toMatchObject({ author_name: "Draft", source });
  });
});
