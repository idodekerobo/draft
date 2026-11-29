import { describe, expect, it, mock } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sleepCloudSession } from "../../../../metaharness/sessions/cloud/sleep";
import { fakeClient, fakeDb, failingOn, type FakeDb } from "../../../routines/fake-client";

type Row = Record<string, unknown>;

const WS = "ws-1";
const SESSION = "session-1";
const RUN = "run-1";
const INPUT = { workspaceId: WS, sessionId: SESSION, runId: RUN };

/** The database function is tested against the database. These tests cover what the service does with each answer. */
function setup(answer: string | { error: string }, inputs: Row[] = []): FakeDb {
  const db = fakeDb(
    { session_inputs: inputs, errors: [] },
    { rpcs: { sleep_cloud_session: () => (typeof answer === "string" ? { data: answer } : { error: { message: answer.error } }) } },
  );
  return db;
}

const errorCodes = (d: FakeDb) => d.tables.errors!.map((row) => (row.detail_json as { code?: string }).code);
const waiting = (state: string): Row => ({ id: crypto.randomUUID(), session_id: SESSION, workspace_id: WS, kind: "message", state });

describe("sleepCloudSession", () => {
  it("asks the database to sleep this run's session, and reports it sleeping without waking anything when nothing waits", async () => {
    const d = setup("committed");
    const wake = mock(async () => ({ status: "woken" }));
    expect(await sleepCloudSession(INPUT, { client: fakeClient(d), wake })).toBe("sleeping");
    expect(d.rpcCalls).toEqual([{ name: "sleep_cloud_session", args: { p_session_id: SESSION, p_workspace_id: WS, p_run_id: RUN } }]);
    expect(wake).not.toHaveBeenCalled();
    expect(d.tables.errors).toEqual([]);
  });

  it("maps a refused, ended or changed answer, and wakes nothing", async () => {
    for (const [answer, outcome] of [["refused_pending", "inputs_pending"], ["ended", "session_ended"], ["changed", "session_changed"]] as const) {
      const wake = mock(async () => ({ status: "woken" }));
      expect(await sleepCloudSession(INPUT, { client: fakeClient(setup(answer, [waiting("queued")])), wake })).toBe(outcome);
      expect(wake).not.toHaveBeenCalled();
    }
  });

  it("wakes the session when an input landed after the sleep committed", async () => {
    const d = setup("committed", [waiting("queued")]);
    const wake = mock(async () => ({ status: "woken" }));
    expect(await sleepCloudSession(INPUT, { client: fakeClient(d), wake })).toBe("sleeping");
    expect(wake).toHaveBeenCalledWith({ workspaceId: WS, sessionId: SESSION });
    expect(d.tables.errors).toEqual([]);
  });

  it("keeps the sleep committed when the wake throws or reports failed, and records it", async () => {
    for (const wake of [mock(async (): Promise<never> => { throw new Error("start down"); }), mock(async () => ({ status: "failed" }))]) {
      const d = setup("committed", [waiting("delivering")]);
      expect(await sleepCloudSession(INPUT, { client: fakeClient(d), wake })).toBe("sleeping");
      expect(errorCodes(d)).toEqual(["session_sleep_failed"]);
    }
  });

  it("answers failed, and records it with the run, when the database call fails, so the host asks again", async () => {
    const d = setup({ error: "db down" });
    expect(await sleepCloudSession(INPUT, { client: fakeClient(d), wake: mock(async () => ({})) })).toBe("failed");
    expect(d.tables.errors![0]).toMatchObject({ agent_run_id: RUN });
    expect(errorCodes(d)).toEqual(["session_sleep_failed"]);
  });

  it("answers sleeping again for a repeat from a run whose sleep already committed, even after a later wake", async () => {
    const d = setup("committed");
    const wake = mock(async () => ({ status: "not_claimed" }));
    expect(await sleepCloudSession(INPUT, { client: fakeClient(d), wake })).toBe("sleeping");
    expect(await sleepCloudSession(INPUT, { client: fakeClient(d), wake })).toBe("sleeping");
  });
});
