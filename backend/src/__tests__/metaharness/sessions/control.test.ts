import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSessionControl } from "../../../metaharness/sessions/control";
import { ControlRefusal, type ControlCaller, type ControlDeps } from "../../../metaharness/sessions/types";
import { fakeClient, fakeDb, type FakeDb } from "../../routines/fake-client";

const WS = "ws-1";
const ME = "me";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HOME = id(1), MINE = id(2), LOCAL = id(3), TEAM = id(4), THEIR_HOME = id(5), KID = id(6), GONE = id(7), ZZZ = id(8), LEAD = id(9), A = id(10), B = id(11), C = id(12), D = id(13);
const base = { workspace_id: WS, is_home: false, session_type: "interactive", status: "live", execution_target: "sandbox", harness: "claude", parent_session_id: null, agent_name: null, team_name: null, task_summary: null, open_approval_count: 0, last_seq: 0, deleted_at: null, title: "t" };

function setup(extraSessions: Array<Record<string, unknown>> = []) {
  const db: FakeDb = fakeDb(
    {
      sessions: [
        { id: HOME, ...base, owner_user_id: ME, is_home: true, execution_target: "backend", title: "Home" },
        { id: MINE, ...base, owner_user_id: ME },
        { id: LOCAL, ...base, owner_user_id: ME, execution_target: "host" },
        { id: TEAM, ...base, owner_user_id: "teammate" },
        { id: THEIR_HOME, ...base, owner_user_id: "teammate", is_home: true, execution_target: "backend" },
        ...extraSessions,
      ],
      session_inputs: [{ id: "m1", session_id: MINE, kind: "message", state: "consumed", created_at: "2026-01-01" }],
      session_watches: [],
      session_events: [],
    },
    {
      defaults: { session_watches: { status: "active" } },
      rpcs: {
        create_session_input: (args) => {
          const row = { id: `in-${db.tables.session_inputs!.length}`, state: "queued", session_id: args.p_session_id, kind: args.p_kind, request_id: args.p_request_id, payload: args.p_payload, created_at: new Date().toISOString() };
          const existing = db.tables.session_inputs!.find((r) => r.session_id === row.session_id && r.request_id && r.request_id === row.request_id);
          if (existing) return { data: existing };
          db.tables.session_inputs!.push(row);
          return { data: row };
        },
        transition_session_input: () => ({ data: true }),
        create_permission_decision: () => ({ data: { outcome: "created" } }),
      },
    },
  );
  const woken: string[] = [];
  const deps: ControlDeps = { client: fakeClient(db) as unknown as SupabaseClient, startDeps: () => { throw new Error("no sandbox"); }, appUrl: () => "https://app.test", wakeHome: async (sessionId) => void woken.push(sessionId) };
  return { db, control: createSessionControl(deps), woken };
}

const agent = (sessionId: string | null = HOME): ControlCaller => ({ actor: "agent", workspaceId: WS, userId: ME, requestingRun: null, sessionId });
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
    const sent = await control.send(agent(), { sessionId: MINE, text: "hi", requestId: "r1" });
    expect(sent).toMatchObject({ state: "queued", woke: "host", watch_id: null });
    expect(db.tables.session_inputs!.some((row) => row.request_id === "r1")).toBe(true);
  });

  it("sends once for a repeated request id", async () => {
    const { control, db } = setup();
    const first = await control.send(agent(), { sessionId: MINE, text: "hi", requestId: "r1" });
    const second = await control.send(agent(), { sessionId: MINE, text: "hi", requestId: "r1" });
    expect(second.input_id).toBe(first.input_id);
    expect(db.tables.session_inputs!.filter((row) => row.request_id === "r1")).toHaveLength(1);
  });

  it("refuses an agent a teammate's session, but lets a person in the app send to it", async () => {
    const { control } = setup();
    expect(await refusal(control.send(agent(), { sessionId: TEAM, text: "x", requestId: "r" }))).toBe("not_session_owner");
    await control.send(person, { sessionId: TEAM, text: "x", requestId: "r" });
  });

  it("answers another person's Home as a session that does not exist, for an agent and a person", async () => {
    const { control } = setup();
    expect(await refusal(control.send(agent(), { sessionId: THEIR_HOME, text: "x", requestId: "r" }))).toBe("session_not_found");
    expect(await refusal(control.send(person, { sessionId: THEIR_HOME, text: "x", requestId: "r" }))).toBe("session_not_found");
  });

  it("wakes Home through its own wake", async () => {
    const { control, woken } = setup();
    const sent = await control.send(agent(MINE), { sessionId: HOME, text: "x", requestId: "r" });
    expect(sent.woke).toBe("home");
    expect(woken).toEqual([HOME]);
  });
});

describe("names and teammates", () => {
  const team = () => setup([
    { id: LEAD, ...base, owner_user_id: ME, title: "Lead", agent_name: "boss" },
    { id: A, ...base, owner_user_id: ME, parent_session_id: LEAD, agent_name: "researcher", team_name: "memo", status: "live", task_summary: "Read the papers" },
    { id: B, ...base, owner_user_id: ME, parent_session_id: LEAD, agent_name: "writer", team_name: "memo", status: "live", task_summary: "Draft the memo" },
    { id: C, ...base, owner_user_id: ME, parent_session_id: id(99), agent_name: "researcher" },
    { id: D, ...base, owner_user_id: ME, parent_session_id: LEAD, agent_name: "loner", status: "live", task_summary: "Something else" },
  ]);

  it("keeps a session outside the team out of reach by name, and out of the teammates list", async () => {
    const { control, db } = team();
    expect(await refusal(control.send(agent(A), { sessionId: "loner", text: "x", requestId: "r" }))).toBe("session_not_found");
    expect(await refusal(control.send(agent(D), { sessionId: "writer", text: "x", requestId: "r" }))).toBe("session_not_found");
    await control.send(agent(LEAD), { sessionId: "loner", text: "go", requestId: "r2" });
    expect(db.rpcCalls.at(-1)!.args.p_session_id).toBe(D);
    expect((await control.inspect(agent(D), { sessionId: D })).siblings).toEqual([]);
  });

  it("addresses a teammate and the lead by name, and tags the message with its sender", async () => {
    const { control, db } = team();
    await control.send(agent(A), { sessionId: "writer", text: "send me your outline", requestId: "r1" });
    expect(db.rpcCalls.at(-1)!.args).toMatchObject({ p_session_id: B, p_payload: { text: '[From "researcher" (session ' + A + ')] send me your outline', source: { type: "peer_message", fromSessionId: A, fromName: "researcher" } } });
    await control.send(agent(A), { sessionId: "lead", text: "done", requestId: "r2" });
    expect(db.rpcCalls.at(-1)!.args.p_session_id).toBe(LEAD);
  });

  it("finds a child by name from its parent, and does not confuse same-named sessions of another parent", async () => {
    const { control, db } = team();
    await control.send(agent(LEAD), { sessionId: "researcher", text: "go", requestId: "r1" });
    expect(db.rpcCalls.at(-1)!.args.p_session_id).toBe(A);
  });

  it("refuses a name outside a Draft session, and one that matches nothing", async () => {
    const { control } = team();
    expect(await refusal(control.send(person, { sessionId: "writer", text: "x", requestId: "r" }))).toBe("name_unavailable");
    expect(await refusal(control.send(agent(A), { sessionId: "nobody", text: "x", requestId: "r" }))).toBe("session_not_found");
  });

  it("does not message a session it may not control by name", async () => {
    const { control } = setup([{ id: A, ...base, owner_user_id: "teammate", parent_session_id: HOME, agent_name: "theirs" }]);
    expect(await refusal(control.send(agent(HOME), { sessionId: "theirs", text: "x", requestId: "r" }))).toBe("session_not_found");
  });

  it("watches the reply to a message it sends, and refuses watch outside a Draft session before sending", async () => {
    const { control, db } = team();
    const sent = await control.send(agent(A), { sessionId: "writer", text: "q", requestId: "r1", watch: true });
    expect(sent.watch_id).toEqual(expect.any(String));
    expect(db.tables.session_watches).toHaveLength(1);
    const before = db.tables.session_inputs!.length;
    expect(await refusal(control.send(agent(LOCAL), { sessionId: B, text: "q", requestId: "r2", watch: true }))).toBe("watch_unavailable");
    expect(db.tables.session_inputs).toHaveLength(before);
  });

  it("limits how many messages one session sends to others in a minute", async () => {
    const { control, db } = team();
    for (let n = 0; n < 20; n++) db.tables.session_inputs!.push({ id: `old-${n}`, session_id: B, kind: "message", payload: { source: { type: "peer_message", fromSessionId: A, fromName: "researcher" } }, created_at: new Date().toISOString() });
    expect(await refusal(control.send(agent(A), { sessionId: "writer", text: "again", requestId: "r9" }))).toBe("rate_limited");
    await control.send(agent(LEAD), { sessionId: "writer", text: "from someone else", requestId: "r10" });
  });

  it("shows a session's name, its teammates and what they are doing", async () => {
    const { control } = team();
    const seen = await control.inspect(agent(A), { sessionId: A });
    expect(seen.name).toBe("researcher");
    expect(seen.siblings).toEqual([{ session_id: B, name: "writer", title: "t", status: "live", doing: "Draft the memo" }]);
  });
});

describe("inspect", () => {
  it("says why a session could not start, and lists the message that was not delivered", async () => {
    const { control, db } = setup([{ id: GONE, ...base, owner_user_id: ME, status: "ended", end_reason: "start_failed", started_at: "2026-12-08T09:00:00Z", last_event_at: null }]);
    db.tables.session_inputs!.push(
      { id: "lost", session_id: GONE, workspace_id: WS, kind: "message", state: "failed", reason: "session_ended", author_user_id: ME, dismissed_at: null, created_at: "2026-12-08T09:01:00Z" },
      { id: "theirs", session_id: GONE, workspace_id: WS, kind: "message", state: "failed", reason: "wake_failed", author_user_id: "teammate", dismissed_at: null, created_at: "2026-12-08T09:02:00Z" },
      { id: "gone", session_id: GONE, workspace_id: WS, kind: "message", state: "failed", reason: "session_ended", author_user_id: ME, dismissed_at: "2026-12-08T09:03:00Z", created_at: "2026-12-08T09:00:30Z" },
    );
    const seen = await control.inspect(person, { sessionId: GONE });
    expect(seen.status).toBe("ended");
    expect(seen.condition).toEqual({ key: "start_failed", label: "Could not start", detail: "The machine could not be set up. Start a new session to try again." });
    expect(seen.undelivered).toEqual([
      { input_id: "theirs", mine: false, line: "Not delivered: the session could not wake" },
      { input_id: "lost", mine: true, line: "Not delivered: the session ended" },
    ]);
  });
});

describe("inspect: a long reply", () => {
  const text = Array.from({ length: 2_000 }, (_, n) => `w${n}`).join(" ");

  function withReply() {
    const made = setup();
    made.db.tables.session_events!.push(
      { session_id: MINE, seq: 5, kind: "assistant_text", payload: { text } },
      { session_id: MINE, seq: 9, kind: "assistant_text", payload: { text: "subagent chatter", agent_id: "sub" } },
    );
    return made;
  }

  it("returns one page, and reading on with next_offset rebuilds the whole reply", async () => {
    const { control } = withReply();
    let out = "";
    let offset: number | undefined;
    let pages = 0;
    for (;;) {
      const seen = await control.inspect(agent(), { sessionId: MINE, replyOffset: offset });
      expect(seen.last_reply_seq).toBe(5);
      expect(seen.last_reply_total_chars).toBe(text.length);
      out += seen.last_reply;
      pages += 1;
      if (seen.last_reply_next_offset === null) break;
      offset = seen.last_reply_next_offset;
    }
    expect(pages).toBeGreaterThan(1);
    expect(out).toBe(text);
  });

  it("says there is no more when the reply fits in a page", async () => {
    const { control, db } = setup();
    db.tables.session_events!.push({ session_id: MINE, seq: 2, kind: "assistant_text", payload: { text: "short" } });
    const seen = await control.inspect(agent(), { sessionId: MINE });
    expect(seen).toMatchObject({ last_reply: "short", last_reply_total_chars: 5, last_reply_next_offset: null });
  });

  it("reads the reply a seq names, and honours the page size", async () => {
    const { control, db } = withReply();
    db.tables.session_events!.push({ session_id: MINE, seq: 12, kind: "assistant_text", payload: { text: "a later reply" } });
    const seen = await control.inspect(agent(), { sessionId: MINE, replySeq: 5, replyLimit: 10 });
    expect(seen.last_reply).toBe(text.slice(0, 10));
    expect(seen.last_reply_next_offset).toBe(10);
    expect((await control.inspect(agent(), { sessionId: MINE })).last_reply).toBe("a later reply");
  });

  it("does not read a subagent's text as the session's reply", async () => {
    const { control } = withReply();
    expect((await control.inspect(agent(), { sessionId: MINE })).last_reply_seq).toBe(5);
  });

  it("returns nothing past the end of the reply", async () => {
    const { control } = withReply();
    const seen = await control.inspect(agent(), { sessionId: MINE, replyOffset: text.length + 50 });
    expect(seen).toMatchObject({ last_reply: "", last_reply_next_offset: null });
  });
});

describe("watch", () => {
  it("is unavailable to a person, a caller with no session, and a session on someone's computer", async () => {
    const { control } = setup();
    expect(await refusal(control.watch(person, { sessionId: MINE }))).toBe("watch_unavailable");
    expect(await refusal(control.watch(agent(null), { sessionId: MINE }))).toBe("watch_unavailable");
    expect(await refusal(control.watch(agent(LOCAL), { sessionId: MINE }))).toBe("watch_unavailable");
  });

  it("watches the latest message once, however often it is asked", async () => {
    const { control, db } = setup();
    const first = await control.watch(agent(HOME), { sessionId: MINE });
    const second = await control.watch(agent(HOME), { sessionId: MINE });
    expect(first).toEqual({ watch_id: expect.any(String), target_input_id: "m1" });
    expect(second.watch_id).toBe(first.watch_id);
    expect(db.tables.session_watches).toHaveLength(1);
  });

  it("refuses a session that is not the owner's", async () => {
    const { control } = setup();
    expect(await refusal(control.watch(agent(HOME), { sessionId: TEAM }))).toBe("not_session_owner");
  });
});

describe("interrupt", () => {
  it("stops the session and cancels the caller's watch on it, leaving other watchers' alone", async () => {
    const { control, db } = setup();
    db.tables.session_watches!.push(
      { id: "mine-watch", watcher_session_id: HOME, target_session_id: MINE, status: "active" },
      { id: "other-watch", watcher_session_id: "someone", target_session_id: MINE, status: "active" },
    );
    const result = await control.interrupt(agent(HOME), { sessionId: MINE, requestId: "r" });
    expect(result).toMatchObject({ stopped: [MINE], watches_cancelled: 1 });
    expect(db.tables.session_watches!.map((w) => [w.id, w.status])).toEqual([["mine-watch", "cancelled"], ["other-watch", "active"]]);
    expect(db.rpcCalls.some((call) => call.name === "create_session_input" && call.args.p_kind === "stop")).toBe(true);
  });

  it("with children, also stops the sessions the target started", async () => {
    const { control } = setup([{ id: KID, ...base, owner_user_id: ME, parent_session_id: MINE }]);
    const result = await control.interrupt(agent(HOME), { sessionId: MINE, requestId: "r", children: true });
    expect(result.stopped.sort()).toEqual([KID, MINE].sort());
  });

  it("skips a session that already ended or is asleep", async () => {
    const { control } = setup([{ id: GONE, ...base, owner_user_id: ME, status: "ended" }, { id: ZZZ, ...base, owner_user_id: ME, status: "sleeping" }]);
    expect((await control.interrupt(agent(), { sessionId: GONE, requestId: "r" })).skipped).toEqual([{ session_id: GONE, reason: "ended" }]);
    expect((await control.interrupt(agent(), { sessionId: ZZZ, requestId: "r" })).skipped).toEqual([{ session_id: ZZZ, reason: "sleeping" }]);
  });
});

describe("start", () => {
  const admitted = (overrides: Record<string, unknown> = {}) => ({ session_id: "s1", input_id: "i1", watch_id: null, existing: true, status: "starting", name: null, ...overrides });

  it("refuses an unknown model, a repo without a branch and a bad name before admitting anything", async () => {
    const { control, db } = setup();
    expect(await refusal(control.start(agent(), { task: "t", requestId: "r", model: "no-such-model" }))).toBe("invalid_start");
    expect(await refusal(control.start(agent(), { task: "t", requestId: "r", repo: "https://github.com/a/b" }))).toBe("invalid_start");
    for (const name of ["Has Caps", "lead", "-x", "a".repeat(41)]) expect(await refusal(control.start(agent(), { task: "t", requestId: "r", name }))).toBe("invalid_name");
    expect(db.rpcCalls.filter((call) => call.name === "admit_delegated_session")).toHaveLength(0);
  });

  it("accepts claude and codex, and refuses pi and an unknown harness with an explanation, before admitting anything", async () => {
    const { control, db } = setup();
    db.rpcs.admit_delegated_session = () => ({ data: admitted({ name: "agent-1" }) });
    await control.start(agent(), { task: "t", requestId: "r1", harness: "claude" });
    await control.start(agent(), { task: "t", requestId: "r3", harness: "codex" });
    for (const [harness, code, words] of [["pi", "not_supported", "pi runs only as Home"], ["gemini", "unknown_harness", "Harnesses: claude, codex, pi"]] as const) {
      const error = await control.start(agent(), { task: "t", requestId: "r2", harness }).catch((e) => e);
      expect(error).toBeInstanceOf(ControlRefusal);
      expect((error as ControlRefusal).code).toBe(code);
      expect((error as ControlRefusal).message).toContain(words);
    }
    expect(db.rpcCalls.filter((call) => call.name === "admit_delegated_session")).toHaveLength(2);
  });

  it("turns the database's limits and a taken name into refusals", async () => {
    for (const code of ["too_deep", "too_many_children", "outside_limits", "name_taken"]) {
      const { control, db } = setup();
      db.rpcs.admit_delegated_session = () => ({ error: { message: code } });
      expect(await refusal(control.start(agent(), { task: "t", requestId: "r" }))).toBe(code);
    }
  });

  it("does not launch again for a repeated request", async () => {
    const { control, db } = setup();
    db.rpcs.admit_delegated_session = () => ({ data: admitted({ name: "agent-1" }) });
    const started = await control.start(agent(), { task: "t", requestId: "r" });
    expect(started).toMatchObject({ session_id: "s1", name: "agent-1", existing: true, url: "https://app.test/sessions/s1" });
  });

  it("asks for a watch only from a session that can be told", async () => {
    const { control, db } = setup();
    const watchFlags: boolean[] = [];
    db.rpcs.admit_delegated_session = (args) => {
      watchFlags.push(args.p_watch as boolean);
      return { data: admitted() };
    };
    await control.start(agent(HOME), { task: "t", requestId: "1" });
    await control.start(agent(LOCAL), { task: "t", requestId: "2" });
    await control.start(agent(null), { task: "t", requestId: "3" });
    await control.start(agent(HOME), { task: "t", requestId: "4", watch: false });
    expect(watchFlags).toEqual([true, false, false, false]);
  });

  const teamOfHome = () => setup([
    { id: A, ...base, owner_user_id: ME, parent_session_id: HOME, agent_name: "agent-1", team_name: "memo", task_summary: "Read the papers" },
    { id: B, ...base, owner_user_id: ME, parent_session_id: HOME, agent_name: "writer", team_name: "memo", task_summary: "Draft the memo", status: "ended" },
    { id: D, ...base, owner_user_id: ME, parent_session_id: HOME, agent_name: "loner", task_summary: "Unrelated", status: "sleeping" },
  ]);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("names the session, tells it who its lead and teammates are, and keeps a summary of its task", async () => {
    const { control, db } = teamOfHome();
    let call: Record<string, unknown> = {};
    db.rpcs.admit_delegated_session = (args) => {
      call = args;
      return { data: admitted({ name: args.p_name }) };
    };
    const started = await control.start(agent(HOME), { task: "Review the memo", requestId: "r", team: "memo" });
    expect(started.name).toBe("agent-2");
    expect(call).toMatchObject({ p_name: "agent-2", p_team_name: "memo", p_source: { type: "delegated_task", fromSessionId: HOME } });
    const task = call.p_task as string;
    expect(task.startsWith("Review the memo\n\n---\n[Draft team brief]")).toBe(true);
    expect(task).toContain('You are "agent-2", started by Home');
    expect(task).toContain(`"agent-1" (session ${A}), live, working on: Read the papers`);
    expect(task).not.toContain('"writer"');
    expect(task).not.toContain('"loner"');
    expect(task).toContain("sessions.send");
    expect((call.p_session as { task_summary: string }).task_summary).toBe("Review the memo");
  });

  it("starts a session without a team alone: no teammates in its brief, and nobody is told", async () => {
    const { control, db } = teamOfHome();
    let call: Record<string, unknown> = {};
    db.rpcs.admit_delegated_session = (args) => {
      call = args;
      return { data: admitted({ name: args.p_name }) };
    };
    await control.start(agent(HOME), { task: "Check the errors table", requestId: "r" });
    await settle();
    expect(call.p_team_name).toBeNull();
    const task = call.p_task as string;
    expect(task).toContain('You are "agent-2", started by Home');
    expect(task).not.toContain("agent-1");
    expect(task).not.toContain("teammate");
    expect(db.rpcCalls.filter((c) => c.name === "create_session_input")).toHaveLength(0);
  });

  it("tells the team about a new member as a team update, without waking anyone", async () => {
    const { control, db, woken } = teamOfHome();
    db.rpcs.admit_delegated_session = (args) => {
      const row = { id: KID, ...base, owner_user_id: ME, parent_session_id: HOME, agent_name: args.p_name, team_name: args.p_team_name, status: "starting", task_summary: "Review" };
      db.tables.sessions!.push(row);
      return { data: admitted({ session_id: KID, name: args.p_name, existing: false }) };
    };
    await control.start(agent(HOME), { task: "Review", requestId: "r", team: "memo" });
    await settle();
    const updates = db.rpcCalls.filter((c) => c.name === "create_session_input").map((c) => c.args);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ p_session_id: A, p_payload: { source: { type: "team_update", sessionId: KID, name: "agent-2" } } });
    expect(woken).toEqual([]);
  });

  it("tells a new member about a teammate that joined while it was being admitted", async () => {
    const { control, db } = teamOfHome();
    db.rpcs.admit_delegated_session = (args) => {
      // Another session in the team was admitted between this one's roster read and its admission.
      db.tables.sessions!.push({ id: C, ...base, owner_user_id: ME, parent_session_id: HOME, agent_name: "late", team_name: "memo", status: "starting", task_summary: "Late" });
      db.tables.sessions!.push({ id: KID, ...base, owner_user_id: ME, parent_session_id: HOME, agent_name: args.p_name, team_name: "memo", status: "starting", task_summary: "Review" });
      return { data: admitted({ session_id: KID, name: args.p_name, existing: false }) };
    };
    await control.start(agent(HOME), { task: "Review", requestId: "r", team: "memo" });
    await settle();
    const updates = db.rpcCalls.filter((c) => c.name === "create_session_input").map((c) => c.args);
    expect(updates.map((u) => u.p_session_id).sort()).toEqual([A, C, KID].sort());
    expect(updates.find((u) => u.p_session_id === KID)).toMatchObject({ p_payload: { source: { type: "team_update", sessionId: C, name: "late" } } });
  });

  it("refuses an invalid team, and a retry that asks for a different session", async () => {
    const { control, db } = setup();
    expect(await refusal(control.start(agent(HOME), { task: "t", requestId: "r", team: "Bad Team" }))).toBe("invalid_team");
    db.rpcs.admit_delegated_session = () => ({ error: { message: "request_conflict" } });
    expect(await refusal(control.start(agent(HOME), { task: "t", requestId: "r" }))).toBe("request_conflict");
  });

  it("gives a session started from a terminal no team brief", async () => {
    const { control, db } = setup();
    let call: Record<string, unknown> = {};
    db.rpcs.admit_delegated_session = (args) => {
      call = args;
      return { data: admitted() };
    };
    await control.start(agent(null), { task: "Just this", requestId: "r", name: "solo" });
    expect(call.p_task).toBe("Just this");
    expect(call.p_name).toBe("solo");
  });
});

describe("answer", () => {
  const ask = (db: FakeDb, seq: number, requestId: string, payload: Record<string, unknown>) => db.tables.session_events!.push({ session_id: MINE, seq, kind: "permission_request", payload: { requestId, ...payload } });
  const decision = (db: FakeDb) => db.rpcCalls.filter((call) => call.name === "create_permission_decision").at(-1)?.args;

  it("answers a question with one question in words, as Draft, for the owner", async () => {
    const { control, db } = setup();
    ask(db, 1, "r1", { kind: "question", questions: [{ key: "k1", question: "Which branch?" }] });
    const done = await control.answer(agent(HOME), { sessionId: MINE, answer: "  main  " });
    expect(done).toEqual({ answered: true, request_id: "r1", answers: { k1: "main" } });
    expect(decision(db)).toMatchObject({ p_session_id: MINE, p_author_user_id: ME, p_author_name: "Draft", p_request_id: "r1", p_decision: "allow", p_answers: { k1: "main" } });
  });

  it("takes answers by key for several questions, and refuses a missing one", async () => {
    const { control, db } = setup();
    ask(db, 1, "r1", { kind: "question", questions: [{ key: "a", question: "A?" }, { key: "b", question: "B?" }] });
    expect(await refusal(control.answer(agent(HOME), { sessionId: MINE, answer: "x" }))).toBe("invalid_answer");
    expect(await refusal(control.answer(agent(HOME), { sessionId: MINE, answers: { a: "1" } }))).toBe("invalid_answer");
    await control.answer(agent(HOME), { sessionId: MINE, answers: { a: "1", b: ["2", "3"] } });
    expect(decision(db)).toMatchObject({ p_answers: { a: "1", b: ["2", "3"] } });
  });

  it("skips a question when asked to decline", async () => {
    const { control, db } = setup();
    ask(db, 1, "r1", { kind: "question", questions: [{ key: "k", question: "Q?" }] });
    await control.answer(agent(HOME), { sessionId: MINE, decline: true });
    expect(decision(db)).toMatchObject({ p_decision: "deny", p_answers: null });
  });

  it("leaves a tool approval and a plan to a person", async () => {
    const { control, db } = setup();
    ask(db, 1, "r1", { kind: "approval", name: "Bash" });
    expect(await refusal(control.answer(agent(HOME), { sessionId: MINE, answer: "yes" }))).toBe("needs_person");
    expect(db.rpcCalls.some((call) => call.name === "create_permission_decision")).toBe(false);
  });

  it("needs the request named when there are several, and refuses when nothing is open or the request is closed", async () => {
    const { control, db } = setup();
    expect(await refusal(control.answer(agent(HOME), { sessionId: MINE, answer: "x" }))).toBe("no_open_request");
    ask(db, 1, "r1", { kind: "question", questions: [{ key: "k", question: "Q?" }] });
    ask(db, 2, "r2", { kind: "question", questions: [{ key: "k", question: "Q2?" }] });
    expect(await refusal(control.answer(agent(HOME), { sessionId: MINE, answer: "x" }))).toBe("request_ambiguous");
    db.tables.session_events!.push({ session_id: MINE, seq: 3, kind: "permission_resolved", payload: { requestId: "r1" } });
    expect(await refusal(control.answer(agent(HOME), { sessionId: MINE, requestId: "r1", answer: "x" }))).toBe("no_open_request");
    await control.answer(agent(HOME), { sessionId: MINE, answer: "x" });
    expect(decision(db)).toMatchObject({ p_request_id: "r2" });
  });

  it("says when a person answered first, and refuses a session that is not the owner's", async () => {
    const { control, db } = setup();
    ask(db, 1, "r1", { kind: "question", questions: [{ key: "k", question: "Q?" }] });
    db.rpcs.create_permission_decision = () => ({ data: { outcome: "already_decided" } });
    expect(await refusal(control.answer(agent(HOME), { sessionId: MINE, answer: "x" }))).toBe("already_answered");
    expect(await refusal(control.answer(agent(HOME), { sessionId: TEAM, answer: "x" }))).toBe("not_session_owner");
  });
});
