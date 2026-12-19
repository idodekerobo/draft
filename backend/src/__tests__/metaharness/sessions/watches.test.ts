import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { deliverWaiting, deliverWatches, sweepWatches } from "../../../metaharness/sessions/watches";
import type { ControlDeps } from "../../../metaharness/sessions/types";
import { fakeDb, fakeClient, type FakeDb } from "../../routines/fake-client";

const WS = "ws-1";
const OWNER = "user-1";
const WATCHER = "watcher-1";
const CHILD = "child-1";
const INPUT = "input-1";

function seed(overrides: { child?: Record<string, unknown>; events?: Array<Record<string, unknown>>; input?: Record<string, unknown>; watcher?: Record<string, unknown> } = {}): { db: FakeDb; deps: ControlDeps } {
  const base = { workspace_id: WS, owner_user_id: OWNER, is_home: false, session_type: "interactive", execution_target: "sandbox", harness: "claude", parent_session_id: null, open_approval_count: 0, last_seq: 0, deleted_at: null };
  const db = fakeDb(
    {
      sessions: [
        { id: WATCHER, ...base, status: "live", title: "Home" , ...overrides.watcher },
        { id: CHILD, ...base, status: "live", title: "List TODOs", parent_session_id: WATCHER, end_reason: null, ...overrides.child },
      ],
      session_inputs: [{ id: INPUT, session_id: CHILD, kind: "message", state: "consumed", consumed_seq: 1, ...overrides.input }],
      session_events: overrides.events ?? [],
      session_watches: [{ id: "w1", workspace_id: WS, watcher_session_id: WATCHER, target_session_id: CHILD, target_input_id: INPUT, status: "active" }],
    },
    {
      rpcs: {
        deliver_watch_result: (args) => {
          const watch = db.tables.session_watches!.find((w) => w.id === args.p_watch_id)!;
          if (watch.status !== "active") return { data: null };
          const input = { id: `delivered-${db.tables.session_inputs!.length}`, session_id: watch.watcher_session_id, kind: "message", payload: { text: args.p_text } };
          db.tables.session_inputs!.push(input);
          Object.assign(watch, { status: "delivered", result: args.p_result, delivered_input_id: input.id });
          return { data: input };
        },
        fail_stuck_delegated_start: () => ({ data: 0 }),
        create_session_input: (args) => {
          const existing = db.tables.session_inputs!.find((r) => r.session_id === args.p_session_id && r.request_id === args.p_request_id);
          if (existing) return { data: existing };
          const row = { id: `in-${db.tables.session_inputs!.length}`, state: "queued", session_id: args.p_session_id, request_id: args.p_request_id, payload: args.p_payload };
          db.tables.session_inputs!.push(row);
          return { data: row };
        },
      },
    },
  );
  const woken: string[] = [];
  const deps: ControlDeps = { client: fakeClient(db) as unknown as SupabaseClient, startDeps: () => { throw new Error("no sandbox"); }, appUrl: () => "https://app.test", wakeHome: async (id) => void woken.push(id) };
  return { db, deps };
}

const turn = (seq: number, outcome: string, inputIds: string[]) => ({ session_id: CHILD, seq, kind: "turn_settled", payload: { outcome, inputIds } });
const reply = (seq: number, text: string) => ({ session_id: CHILD, seq, kind: "assistant_text", payload: { text } });

describe("deliverWatches", () => {
  it("does nothing while the watched reply is still going", async () => {
    const { db, deps } = seed({ events: [reply(2, "working")] });
    await deliverWatches(deps, WS, CHILD);
    expect(db.tables.session_watches![0]!.status).toBe("active");
  });

  it("tells the watcher once, with the reply that belongs to the watched message and a link", async () => {
    const { db, deps } = seed({ events: [reply(2, "first draft"), reply(3, "Found 4 TODOs."), turn(4, "completed", [INPUT])] });
    await deliverWatches(deps, WS, CHILD);
    await deliverWatches(deps, WS, CHILD);
    const delivered = db.tables.session_inputs!.filter((row) => row.session_id === WATCHER);
    expect(delivered).toHaveLength(1);
    expect((delivered[0]!.payload as { text: string }).text).toBe('[Result from session "List TODOs" (id child-1) — completed] Found 4 TODOs.\nOpen: https://app.test/sessions/child-1');
    expect(db.tables.session_watches![0]).toMatchObject({ status: "delivered" });
  });

  it("marks a reply it cut, and says how to read the rest", async () => {
    const long = "x".repeat(4_000) + "TAIL";
    const { db, deps } = seed({ events: [reply(3, long), turn(4, "completed", [INPUT])] });
    await deliverWatches(deps, WS, CHILD);
    const text = (db.tables.session_inputs!.at(-1)!.payload as { text: string }).text;
    expect(text).not.toContain("TAIL");
    expect(text).toContain(`[Cut: showing the first 4,000 of 4,004 characters. Read the rest with sessions.inspect (session_id ${CHILD}, reply_seq 3, reply_offset 4000).]`);
  });

  it("adds no note to a reply that fits", async () => {
    const { db, deps } = seed({ events: [reply(3, "Found 4 TODOs."), turn(4, "completed", [INPUT])] });
    await deliverWatches(deps, WS, CHILD);
    expect((db.tables.session_inputs!.at(-1)!.payload as { text: string }).text).not.toContain("[Cut");
  });

  it("says there was no reply when the turn ended with no assistant text, without holding the result back", async () => {
    const { db, deps } = seed({ events: [turn(2, "completed", [INPUT])] });
    await deliverWatches(deps, WS, CHILD);
    expect((db.tables.session_inputs!.at(-1)!.payload as { text: string }).text).toContain("(no reply)");
  });

  it("stops the reply at the next message someone sends, so a later turn's text is not this one's", async () => {
    const userMessage = { session_id: CHILD, seq: 3, kind: "user_message", payload: { text: "another question" } };
    const { db, deps } = seed({ events: [reply(2, "First answer."), turn(2.5, "completed", [INPUT]), userMessage, reply(4, "Second answer.")] });
    await deliverWatches(deps, WS, CHILD);
    const text = (db.tables.session_inputs!.at(-1)!.payload as { text: string }).text;
    expect(text).toContain("First answer.");
    expect(text).not.toContain("Second answer.");
  });

  it("ignores a turn that answered a different message", async () => {
    const { db, deps } = seed({ events: [reply(2, "other"), turn(3, "completed", ["someone-elses"])] });
    await deliverWatches(deps, WS, CHILD);
    expect(db.tables.session_watches![0]!.status).toBe("active");
  });

  it("reports an interrupted turn as interrupted", async () => {
    const { db, deps } = seed({ events: [turn(3, "interrupted", [INPUT])] });
    await deliverWatches(deps, WS, CHILD);
    expect((db.tables.session_inputs!.at(-1)!.payload as { text: string }).text).toContain("— interrupted]");
  });

  it("still says it did not start when the waiting task was failed along with the session", async () => {
    const { db, deps } = seed({ child: { status: "ended", end_reason: "start_failed" }, input: { state: "failed", consumed_seq: null } });
    await deliverWatches(deps, WS, CHILD);
    expect((db.tables.session_inputs!.at(-1)!.payload as { text: string }).text).toContain("— failed to start]");
  });

  it("tells the watcher a start failed when the session ended before taking its task", async () => {
    const { db, deps } = seed({ child: { status: "ended", end_reason: "start_failed" }, input: { state: "queued", consumed_seq: null } });
    await deliverWatches(deps, WS, CHILD);
    expect((db.tables.session_inputs!.at(-1)!.payload as { text: string }).text).toContain("— failed to start]");
  });

  it("tells the watcher when a message failed", async () => {
    const { db, deps } = seed({ input: { state: "failed", consumed_seq: null } });
    await deliverWatches(deps, WS, CHILD);
    expect((db.tables.session_inputs!.at(-1)!.payload as { text: string }).text).toContain("— failed]");
  });

  it("cancels the watch when the target became another person's Home", async () => {
    const { db, deps } = seed({ child: { is_home: true, owner_user_id: "someone-else" }, events: [turn(3, "completed", [INPUT])] });
    await deliverWatches(deps, WS, CHILD);
    expect(db.tables.session_watches![0]).toMatchObject({ status: "cancelled", result: { reason: "access_lost" } });
  });

  it("delivers nothing for a watch that was cancelled", async () => {
    const { db, deps } = seed({ events: [turn(3, "completed", [INPUT])] });
    db.tables.session_watches![0]!.status = "cancelled";
    await deliverWatches(deps, WS, CHILD);
    expect(db.tables.session_inputs!.filter((row) => row.session_id === WATCHER)).toHaveLength(0);
  });
});

describe("sweepWatches", () => {
  it("delivers watches that settled without a trigger, and leaves stuck starts to the cloud reconciler", async () => {
    const { db, deps } = seed({ events: [reply(2, "Done."), turn(3, "completed", [INPUT])] });
    await sweepWatches(deps);
    expect(db.rpcCalls.map((call) => call.name)).not.toContain("fail_stuck_delegated_start");
    expect(db.tables.session_watches![0]!.status).toBe("delivered");
  });
});

const asked = (seq: number, requestId: string, payload: Record<string, unknown>) => ({ session_id: CHILD, seq, kind: "permission_request", payload: { requestId, ...payload } });
const answered = (seq: number, requestId: string) => ({ session_id: CHILD, seq, kind: "permission_resolved", payload: { requestId } });
const toWatcher = (db: FakeDb) => db.tables.session_inputs!.filter((row) => row.session_id === WATCHER);

describe("deliverWaiting", () => {
  it("tells the watcher once when the session stops for an approval, and keeps the watch active", async () => {
    const { db, deps } = seed({ events: [asked(2, "req-1", { kind: "approval", name: "Bash", input: { command: "rm -rf build" } })] });
    await deliverWaiting(deps, WS, CHILD);
    await deliverWaiting(deps, WS, CHILD);
    const notices = toWatcher(db);
    expect(notices).toHaveLength(1);
    const payload = notices[0]!.payload as { text: string; steer: boolean; source: unknown };
    expect(payload.text).toContain('[Session "List TODOs" (id child-1) is waiting for a person — approval needed: Bash {"command":"rm -rf build"}]');
    expect(payload.text).toContain("Open: https://app.test/sessions/child-1");
    expect(payload).toMatchObject({ steer: false, source: { type: "watch_waiting", childSessionId: CHILD } });
    expect(db.tables.session_watches![0]!.status).toBe("active");
  });

  it("tells the watcher it may answer a question with sessions.answer, with the keys and choices, and that an approval is a person's", async () => {
    const { db, deps } = seed({ events: [asked(2, "q1", { kind: "question", questions: [{ key: "branch", question: "Which branch?", options: [{ label: "main" }, { label: "dev" }] }] }), asked(3, "a1", { kind: "approval", name: "Bash" })] });
    await deliverWaiting(deps, WS, CHILD);
    const [question, approval] = toWatcher(db).map((row) => (row.payload as { text: string }).text);
    expect(question).toContain("sessions.answer (request q1; branch: Which branch? (main | dev))");
    expect(question).toContain("Do not guess");
    expect(approval).toContain("Only a person can approve this");
    expect(approval).not.toContain("sessions.answer");
  });

  it("says what a question asks, and tells again for a second request", async () => {
    const { db, deps } = seed({ events: [asked(2, "q1", { kind: "question", questions: [{ question: "Which branch?" }, { question: "Force push?" }] })] });
    await deliverWaiting(deps, WS, CHILD);
    db.tables.session_events!.push(asked(3, "q2", { kind: "plan" }));
    await deliverWaiting(deps, WS, CHILD);
    const texts = toWatcher(db).map((row) => (row.payload as { text: string }).text);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("question: Which branch? / Force push?");
    expect(texts[1]).toContain("a plan needs a decision");
  });

  it("says nothing about a request that was answered, or when nobody watches", async () => {
    const { db, deps } = seed({ events: [asked(2, "req-1", { kind: "approval", name: "Bash" }), answered(3, "req-1")] });
    await deliverWaiting(deps, WS, CHILD);
    expect(toWatcher(db)).toHaveLength(0);
    const quiet = seed({ events: [asked(2, "req-1", { kind: "approval", name: "Bash" })] });
    quiet.db.tables.session_watches![0]!.status = "cancelled";
    await deliverWaiting(quiet.deps, WS, CHILD);
    expect(toWatcher(quiet.db)).toHaveLength(0);
  });

  it("is part of the sweep, so a missed notice is sent later", async () => {
    const { db, deps } = seed({ events: [asked(2, "req-1", { kind: "approval", name: "Bash" })] });
    await sweepWatches(deps);
    expect(toWatcher(db)).toHaveLength(1);
  });
});

describe("sweepWatches covers every active watch", () => {
  it("reaches a watch that sorts after a hundred that never settle", async () => {
    const { db, deps } = seed({ events: [reply(2, "Done."), turn(3, "completed", [INPUT])] });
    const unsettled = Array.from({ length: 150 }, (_, n) => ({ id: `a-${String(n).padStart(3, "0")}`, workspace_id: WS, watcher_session_id: WATCHER, target_session_id: `quiet-${n}`, target_input_id: `i-${n}`, status: "active" }));
    for (const watch of unsettled) db.tables.sessions!.push({ id: watch.target_session_id, workspace_id: WS, owner_user_id: OWNER, is_home: false, status: "live", title: "q", execution_target: "sandbox" });
    db.tables.session_watches!.unshift(...unsettled);
    db.tables.session_watches!.find((w) => w.id === "w1")!.id = "z-last";
    await sweepWatches(deps);
    expect(db.tables.session_watches!.find((w) => w.id === "z-last")!.status).toBe("delivered");
  });
});

describe("outcomes that are not known", () => {
  const old = (ms: number) => new Date(Date.now() - ms).toISOString();
  const texts = (db: FakeDb) => db.tables.session_inputs!.filter((row) => row.session_id === WATCHER).map((row) => (row.payload as { text: string }).text);
  const deliveries = (db: FakeDb) => db.rpcCalls.filter((call) => call.name === "deliver_watch_result");

  it("tells the watcher once, plainly, that a message may not have arrived, and does not resend it", async () => {
    const { db, deps } = seed({ input: { state: "uncertain", consumed_seq: null, updated_at: old(5 * 60_000) } });
    await deliverWatches(deps, WS, CHILD);
    expect(texts(db)).toHaveLength(1);
    expect(texts(db)[0]).toContain("— uncertain]");
    expect(texts(db)[0]).toContain("did not resend it");
    expect(deliveries(db)[0]!.args.p_expect).toBe("uncertain");
    expect(db.tables.session_inputs!.find((row) => row.id === INPUT)).toMatchObject({ state: "uncertain" });
  });

  it("gives a message that may still be confirmed from the transcript a minute first", async () => {
    const { db, deps } = seed({ input: { state: "uncertain", consumed_seq: null, updated_at: old(5_000) } });
    await deliverWatches(deps, WS, CHILD);
    expect(texts(db)).toEqual([]);
    expect(db.tables.session_watches![0]!.status).toBe("active");
  });

  it("does not tell the watcher again when the transcript later shows the message was taken and its turn ended", async () => {
    const { db, deps } = seed({ input: { state: "uncertain", consumed_seq: null, updated_at: old(5 * 60_000) } });
    await deliverWatches(deps, WS, CHILD);
    Object.assign(db.tables.session_inputs!.find((row) => row.id === INPUT)!, { state: "consumed", consumed_seq: 1 });
    db.tables.session_events!.push(reply(2, "Late answer."), turn(3, "completed", [INPUT]));
    await deliverWatches(deps, WS, CHILD);
    expect(texts(db)).toHaveLength(1);
    expect(db.tables.session_watches![0]!.status).toBe("delivered");
  });

  it("leaves the watch open when the database says the result is stale, so a turn that settled meanwhile is reported instead", async () => {
    const { db, deps } = seed({ input: { state: "uncertain", consumed_seq: null, updated_at: old(5 * 60_000) } });
    db.rpcs.deliver_watch_result = () => ({ data: null });
    await deliverWatches(deps, WS, CHILD);
    expect(texts(db)).toEqual([]);
    expect(db.tables.session_watches![0]!.status).toBe("active");
  });

  it("says the outcome is unknown when the session went to sleep after taking the message and nothing recorded how its turn ended", async () => {
    const { db, deps } = seed({ child: { status: "sleeping", last_seen: old(10 * 60_000) }, events: [reply(2, "Half an answer")] });
    await deliverWatches(deps, WS, CHILD);
    expect(texts(db)[0]).toContain("— unknown]");
    expect(texts(db)[0]).toContain("Its last message was: Half an answer");
    expect(texts(db)[0]).not.toContain("completed");
    expect(deliveries(db)[0]!.args.p_expect).toBe("unknown");
  });

  it("does not call a session unknown that only just went to sleep, or one whose turn was recorded", async () => {
    const recent = seed({ child: { status: "sleeping", last_seen: old(10_000) } });
    await deliverWatches(recent.deps, WS, CHILD);
    expect(texts(recent.db)).toEqual([]);

    const settledTurn = seed({ child: { status: "sleeping", last_seen: old(10 * 60_000) }, events: [reply(2, "Done."), turn(3, "completed", [INPUT])] });
    await deliverWatches(settledTurn.deps, WS, CHILD);
    expect(texts(settledTurn.db)[0]).toContain("— completed]");
  });
});
