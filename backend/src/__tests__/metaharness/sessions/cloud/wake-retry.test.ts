import { describe, expect, it, mock } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { retryUndeliveredWakes, WAKE_RETRY_MAX_ATTEMPTS } from "../../../../metaharness/sessions/cloud/wake-retry";
import { FlyMachinesApiError } from "../../../../metaharness/sandbox/providers/fly/fly-machines";
import { isTransientProviderFailure, SANDBOX_UNAVAILABLE } from "../../../../metaharness/sessions/cloud/provider-failure";
import { failingOn, fakeClient, fakeDb, type FakeDb } from "../../../routines/fake-client";

function setup(claimed: Array<{ session_id: string; workspace_id: string; attempts: number }>, claimError?: string) {
  const settled: Array<{ id: unknown; ok: unknown }> = [];
  const db: FakeDb = fakeDb({ errors: [] }, {
    rpcs: {
      claim_sleeping_sessions_with_inputs: () => (claimError ? { error: { message: claimError } } : { data: claimed }),
      settle_wake_retry: (args) => {
        settled.push({ id: args.p_session_id, ok: args.p_succeeded });
        return { data: null };
      },
    },
  });
  return { db, settled, client: fakeClient(db) as unknown as SupabaseClient };
}
const row = (id: string, attempts = 1) => ({ session_id: id, workspace_id: "ws", attempts });
const errorCodes = (db: FakeDb) => db.tables.errors!.map((e) => (e.detail_json as { code?: string }).code);

describe("retryUndeliveredWakes", () => {
  it("wakes each claimed session once and clears its retry state when the wake started", async () => {
    const { client, settled } = setup([row("a"), row("b")]);
    const wake = mock(async (_session: { workspaceId: string; sessionId: string }) => ({ status: "woken", runId: "r" }));
    expect(await retryUndeliveredWakes({ client, wake })).toEqual({ claimed: 2, woken: 2, failed: 0 });
    expect(wake.mock.calls.map((c) => c[0])).toEqual([{ workspaceId: "ws", sessionId: "a" }, { workspaceId: "ws", sessionId: "b" }]);
    expect(settled).toEqual([{ id: "a", ok: true }, { id: "b", ok: true }]);
  });

  it("treats another caller's wake and an ended session as done, and never retries them", async () => {
    const { client, settled } = setup([row("a"), row("b")]);
    const answers = [{ status: "not_claimed" }, { status: "ended" }];
    expect(await retryUndeliveredWakes({ client, wake: async () => answers.shift() })).toMatchObject({ woken: 0, failed: 0 });
    expect(settled.every((s) => s.ok === true)).toBe(true);
  });

  it("backs a failed wake off, and a thrown one too, recording the throw and carrying on with the rest", async () => {
    const { client, settled, db } = setup([row("a"), row("b"), row("c")]);
    const answers: Array<() => Promise<unknown>> = [async () => ({ status: "failed" }), async () => { throw new Error("provider down"); }, async () => ({ status: "woken" })];
    expect(await retryUndeliveredWakes({ client, wake: () => answers.shift()!() })).toEqual({ claimed: 3, woken: 1, failed: 2 });
    expect(settled).toEqual([{ id: "a", ok: false }, { id: "b", ok: false }, { id: "c", ok: true }]);
    expect(errorCodes(db)).toEqual(["wake_retry_failed"]);
  });

  it("after the last try, fails the waiting messages, records once, and resets the retry count", async () => {
    const { client, db, settled } = setup([row("a", WAKE_RETRY_MAX_ATTEMPTS)]);
    db.tables.session_inputs = [
      { id: "i1", session_id: "a", workspace_id: "ws", state: "queued" },
      { id: "i2", session_id: "a", workspace_id: "ws", state: "consumed" },
    ];
    await retryUndeliveredWakes({ client, wake: async () => ({ status: "failed" }) });
    expect(errorCodes(db)).toEqual(["wake_retry_exhausted"]);
    expect(db.tables.session_inputs!.map((input) => [input.state, input.reason ?? null])).toEqual([["failed", "wake_failed"], ["consumed", null]]);
    expect(settled).toEqual([{ id: "a", ok: true }]);
  });

  it("keeps the retry count when the waiting messages could not be failed", async () => {
    const { db, settled } = setup([row("a", WAKE_RETRY_MAX_ATTEMPTS)]);
    const client = failingOn(fakeClient(db), "session_inputs", "inputs down");
    await retryUndeliveredWakes({ client, wake: async () => ({ status: "failed" }) });
    expect(errorCodes(db)).toEqual(["wake_retry_exhausted", "wake_inputs_failed"]);
    expect(settled).toEqual([{ id: "a", ok: false }]);
  });

  it("throws when the batch cannot be claimed, so the scheduler records the step as failed", async () => {
    const { client } = setup([], "db down");
    await expect(retryUndeliveredWakes({ client, wake: async () => ({}) })).rejects.toMatchObject({ message: "db down" });
  });

  it("does nothing when no session is due", async () => {
    const { client } = setup([]);
    const wake = mock(async () => ({}));
    expect(await retryUndeliveredWakes({ client, wake })).toEqual({ claimed: 0, woken: 0, failed: 0 });
    expect(wake).not.toHaveBeenCalled();
  });
});

describe("isTransientProviderFailure", () => {
  const api = (status: number) => new FlyMachinesApiError({ method: "POST", url: "u", status });

  it("is true for a busy or unreachable provider", () => {
    for (const status of [408, 429, 500, 502, 503, 504]) expect(isTransientProviderFailure(api(status))).toBe(true);
    expect(isTransientProviderFailure(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isTransientProviderFailure(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientProviderFailure(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
  });

  it("is false for a rejected request, a missing app, and anything it does not recognise", () => {
    for (const status of [400, 401, 403, 404, 422]) expect(isTransientProviderFailure(api(status))).toBe(false);
    expect(isTransientProviderFailure(new Error("FLY_SANDBOX_IMAGE must be an immutable registry reference"))).toBe(false);
    expect(isTransientProviderFailure("boom")).toBe(false);
  });

  it("names an outage with its own failure code", () => {
    expect(SANDBOX_UNAVAILABLE).toBe("sandbox_unavailable");
  });
});
