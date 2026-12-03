import { beforeEach, describe, expect, it } from "bun:test";
import { wakeSessionsWaitingForLogin } from "../../../../metaharness/sessions/cloud/wake-waiting";
import { fakeClient, fakeDb } from "../../../routines/fake-client";

const woken: string[] = [];
const wake = async (input: { sessionId: string }) => void woken.push(input.sessionId);
const WS = "w1";
const session = (id: string, over: Record<string, unknown> = {}) => ({ id, workspace_id: WS, harness: "codex", execution_target: "sandbox", status: "sleeping", deleted_at: null, last_event_at: "2026-12-03T00:00:00Z", ...over });
const input = (sessionId: string, state: string) => ({ id: crypto.randomUUID(), session_id: sessionId, workspace_id: WS, state });

beforeEach(() => {
  woken.length = 0;
});

describe("sessions waiting for a login", () => {
  it("wakes the sleeping sessions of the harness that hold queued messages, and no others", async () => {
    const db = fakeDb({
      sessions: [session("waiting"), session("empty"), session("awake", { status: "live" }), session("claude", { harness: "claude" }), session("other-ws", { workspace_id: "w2" })],
      session_inputs: [input("waiting", "queued"), input("empty", "consumed"), input("awake", "queued"), input("claude", "queued"), input("other-ws", "queued")],
    });
    await wakeSessionsWaitingForLogin(fakeClient(db), WS, "codex", wake);
    await Promise.resolve();
    expect(woken).toEqual(["waiting"]);
  });
});
