import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSessionControl } from "../../../metaharness/sessions/control";
import { ControlRefusal, type ControlCaller, type ControlDeps } from "../../../metaharness/sessions/types";
import { fakeClient, fakeDb, type FakeDb } from "../../routines/fake-client";

const WS = "ws-1";
const ME = "me";
const base = { workspace_id: WS, is_home: false, session_type: "interactive", status: "live", execution_target: "sandbox", harness: "claude", parent_session_id: null, open_approval_count: 0, last_seq: 0, deleted_at: null, title: "t" };

function setup(extraSessions: Array<Record<string, unknown>> = []) {
  const db: FakeDb = fakeDb(
    {
      sessions: [
        { id: "home", ...base, owner_user_id: ME, is_home: true, execution_target: "backend" },
        { id: "mine", ...base, owner_user_id: ME },
        { id: "local", ...base, owner_user_id: ME, execution_target: "host" },
        { id: "team", ...base, owner_user_id: "teammate" },
        { id: "their-home", ...base, owner_user_id: "teammate", is_home: true, execution_target: "backend" },
        ...extraSessions,
      ],
      session_inputs: [{ id: "m1", session_id: "mine", kind: "message", state: "consumed", created_at: "2026-01-01" }],
      session_watches: [],
    },
    {
      defaults: { session_watches: { status: "active" } },
      rpcs: {
        create_session_input: (args) => {
          const row = { id: `in-${db.tables.session_inputs!.length}`, state: "queued", session_id: args.p_session_id, kind: args.p_kind, request_id: args.p_request_id };
          const existing = db.tables.session_inputs!.find((r) => r.session_id === row.session_id && r.request_id && r.request_id === row.request_id);
          if (existing) return { data: existing };
          db.tables.session_inputs!.push(row);
          return { data: row };
        },
        transition_session_input: () => ({ data: true }),
      },
    },
  );
  const woken: string[] = [];
  const deps: ControlDeps = { client: fakeClient(db) as unknown as SupabaseClient, startDeps: () => { throw new Error("no sandbox"); }, appUrl: () => "https://app.test", wakeHome: async (id) => void woken.push(id) };
  return { db, control: createSessionControl(deps), woken };
}

const agent = (sessionId: string | null = "home"): ControlCaller => ({ actor: "agent", workspaceId: WS, userId: ME, requestingRun: null, sessionId });
const person: ControlCaller = { actor: "person", workspaceId: WS, userId: ME, requestingRun: null, sessionId: null };
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ControlRefusal) return error.code;
    throw error;
  }
  return null;
};

describe("send", () => {
  it("lets an agent message its owner's session and wakes it", async () => {
    const { control, db } = setup();
    const sent = await control.send(agent(), { sessionId: "mine", text: "hi", requestId: "r1" });
    expect(sent).toMatchObject({ state: "queued", woke: "host" });
    expect(db.tables.session_inputs!.some((row) => row.request_id === "r1")).toBe(true);
  });

  it("sends once for a repeated request id", async () => {
    const { control, db } = setup();
    const first = await control.send(agent(), { sessionId: "mine", text: "hi", requestId: "r1" });
    const second = await control.send(agent(), { sessionId: "mine", text: "hi", requestId: "r1" });
    expect(second.input_id).toBe(first.input_id);
    expect(db.tables.session_inputs!.filter((row) => row.request_id === "r1")).toHaveLength(1);
  });

  it("refuses an agent a teammate's session, but lets a person in the app send to it", async () => {
    const { control } = setup();
    expect(await refusal(control.send(agent(), { sessionId: "team", text: "x", requestId: "r" }))).toBe("not_session_owner");
    await control.send(person, { sessionId: "team", text: "x", requestId: "r" });
  });

  it("answers another person's Home as a session that does not exist, for an agent and a person", async () => {
    const { control } = setup();
    expect(await refusal(control.send(agent(), { sessionId: "their-home", text: "x", requestId: "r" }))).toBe("session_not_found");
    expect(await refusal(control.send(person, { sessionId: "their-home", text: "x", requestId: "r" }))).toBe("session_not_found");
  });

  it("wakes Home through its own wake", async () => {
    const { control, woken } = setup();
    const sent = await control.send(agent("mine"), { sessionId: "home", text: "x", requestId: "r" });
    expect(sent.woke).toBe("home");
    expect(woken).toEqual(["home"]);
  });
});

describe("watch", () => {
  it("is unavailable to a person, a caller with no session, and a session on someone's computer", async () => {
    const { control } = setup();
    expect(await refusal(control.watch(person, { sessionId: "mine" }))).toBe("watch_unavailable");
    expect(await refusal(control.watch(agent(null), { sessionId: "mine" }))).toBe("watch_unavailable");
    expect(await refusal(control.watch(agent("local"), { sessionId: "mine" }))).toBe("watch_unavailable");
  });

  it("watches the latest message once, however often it is asked", async () => {
    const { control, db } = setup();
    const first = await control.watch(agent("home"), { sessionId: "mine" });
    const second = await control.watch(agent("home"), { sessionId: "mine" });
    expect(first).toEqual({ watch_id: expect.any(String), target_input_id: "m1" });
    expect(second.watch_id).toBe(first.watch_id);
    expect(db.tables.session_watches).toHaveLength(1);
  });

  it("refuses a session that is not the owner's", async () => {
    const { control } = setup();
    expect(await refusal(control.watch(agent("home"), { sessionId: "team" }))).toBe("not_session_owner");
  });
});

describe("interrupt", () => {
  it("stops the session and cancels the caller's watch on it, leaving other watchers' alone", async () => {
    const { control, db } = setup();
    db.tables.session_watches!.push(
      { id: "mine-watch", watcher_session_id: "home", target_session_id: "mine", status: "active" },
      { id: "other-watch", watcher_session_id: "someone", target_session_id: "mine", status: "active" },
    );
    const result = await control.interrupt(agent("home"), { sessionId: "mine", requestId: "r" });
    expect(result).toMatchObject({ stopped: ["mine"], watches_cancelled: 1 });
    expect(db.tables.session_watches!.map((w) => [w.id, w.status])).toEqual([["mine-watch", "cancelled"], ["other-watch", "active"]]);
    expect(db.rpcCalls.some((call) => call.name === "create_session_input" && call.args.p_kind === "stop")).toBe(true);
  });

  it("with children, also stops the sessions the target started", async () => {
    const { control } = setup([{ id: "kid", ...base, owner_user_id: ME, parent_session_id: "mine" }]);
    const result = await control.interrupt(agent("home"), { sessionId: "mine", requestId: "r", children: true });
    expect(result.stopped.sort()).toEqual(["kid", "mine"]);
  });

  it("skips a session that already ended or is asleep", async () => {
    const { control } = setup([{ id: "gone", ...base, owner_user_id: ME, status: "ended" }, { id: "zzz", ...base, owner_user_id: ME, status: "sleeping" }]);
    expect((await control.interrupt(agent(), { sessionId: "gone", requestId: "r" })).skipped).toEqual([{ session_id: "gone", reason: "ended" }]);
    expect((await control.interrupt(agent(), { sessionId: "zzz", requestId: "r" })).skipped).toEqual([{ session_id: "zzz", reason: "sleeping" }]);
  });
});

describe("start", () => {
  it("refuses an unknown model and a repo without a branch before admitting anything", async () => {
    const { control, db } = setup();
    expect(await refusal(control.start(agent(), { task: "t", requestId: "r", model: "no-such-model" }))).toBe("invalid_start");
    expect(await refusal(control.start(agent(), { task: "t", requestId: "r", repo: "https://github.com/a/b" }))).toBe("invalid_start");
    expect(db.rpcCalls.filter((call) => call.name === "admit_delegated_session")).toHaveLength(0);
  });

  it("turns the database's limits into refusals", async () => {
    for (const code of ["too_deep", "too_many_children", "outside_limits"]) {
      const { control, db } = setup();
      db.rpcs.admit_delegated_session = () => ({ error: { message: code } });
      expect(await refusal(control.start(agent(), { task: "t", requestId: "r" }))).toBe(code);
    }
  });

  it("does not launch again for a repeated request", async () => {
    const { control, db } = setup();
    db.rpcs.admit_delegated_session = (args) => ({ data: { session_id: "s1", input_id: "i1", watch_id: null, existing: true, status: "starting", p: args.p_request_id } });
    const started = await control.start(agent(), { task: "t", requestId: "r" });
    expect(started).toMatchObject({ session_id: "s1", existing: true, url: "https://app.test/sessions/s1" });
  });

  it("asks for a watch only from a session that can be told", async () => {
    const { control, db } = setup();
    const watchFlags: boolean[] = [];
    db.rpcs.admit_delegated_session = (args) => {
      watchFlags.push(args.p_watch as boolean);
      return { data: { session_id: "s1", input_id: "i1", watch_id: null, existing: true, status: "starting" } };
    };
    await control.start(agent("home"), { task: "t", requestId: "1" });
    await control.start(agent("local"), { task: "t", requestId: "2" });
    await control.start(agent(null), { task: "t", requestId: "3" });
    await control.start(agent("home"), { task: "t", requestId: "4", watch: false });
    expect(watchFlags).toEqual([true, false, false, false]);
  });
});
