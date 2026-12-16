import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseAgentRunId, parseWorkspaceId } from "draft-core/run-spec";
import { createAgentRunToken } from "../../metaharness/runs/run-token";

const caller = { userId: "user-2", accessToken: "token-2" };

type Row = Record<string, unknown>;
let tables: Record<string, Row[]> = {};
let rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
let rpcResult: { data: unknown; error: { message: string } | null } = { data: null, error: null };

function queryBuilder(table: string) {
  const eqs: [string, unknown][] = [];
  const ins: [string, unknown[]][] = [];
  const matches = () => (tables[table] ?? []).filter((row) => eqs.every(([c, v]) => row[c] === v) && ins.every(([c, vs]) => vs.includes(row[c])));
  let patch: Row | null = null;
  const builder = {
    update: (value: Row) => (patch = value, builder),
    select: () => builder,
    eq: (col: string, value: unknown) => (eqs.push([col, value]), builder),
    in: (col: string, values: unknown[]) => (ins.push([col, values]), builder),
    is: () => builder,
    order: () => builder,
    async maybeSingle() {
      const rows = matches();
      if (patch) rows.forEach((row) => Object.assign(row, patch));
      return { data: rows[0] ?? null, error: null };
    },
    then(resolve: (value: unknown) => unknown) {
      return resolve({ data: matches(), error: null });
    },
  };
  return builder;
}

mock.module("../../auth/withAuth", () => ({
  withAuth: (handler: (request: Request, authenticatedCaller: typeof caller) => unknown) => (request: Request) => handler(request, caller),
}));
mock.module("../../auth/workspace-access", () => ({ assertWorkspaceAccess: async () => null }));
mock.module("../../db/client", () => ({
  serviceClient: {
    from: (table: string) => queryBuilder(table),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn === "create_session_input" && args.p_kind === "stop" && !rpcResult.error) return { data: { id: "stop-1" }, error: null };
      return rpcResult;
    },
  },
}));

const routes = await import("../../routes/sessions-live-approvals");

const WS = "ws-1";
const SESSION = "session-1";

function request(path: string, body: unknown, params: Record<string, string> = {}) {
  const req = new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) });
  return Object.assign(req, { params: { id: WS, sessionId: SESSION, ...params } }) as never;
}

beforeEach(() => {
  rpcCalls = [];
  rpcResult = { data: null, error: null };
  tables = {
    sessions: [{ id: SESSION, workspace_id: WS, owner_user_id: "user-2", host_id: "host-1", status: "live", last_seq: 0 }],
    session_inputs: [],
    users: [{ id: "user-2", display_name: "Priya", email: "p@example.test" }],
  };
});

describe("deciding a permission request", () => {
  const decide = (body: unknown, requestId = "r1") => routes.DECISION(request("/x", body, { requestId }));

  it("records the decision with the author taken from the caller", async () => {
    rpcResult = { data: { outcome: "created" }, error: null };
    const res = await decide({ decision: "allow", author_user_id: "attacker" });
    expect(res.status).toBe(201);
    expect(rpcCalls[0]!.args).toMatchObject({ p_author_user_id: "user-2", p_author_name: "Priya", p_request_id: "r1", p_decision: "allow" });
  });

  it("tells a late decider who decided first", async () => {
    rpcResult = { data: { outcome: "already_decided", by_name: "Dev", decision: "deny" }, error: null };
    const res = await decide({ decision: "allow" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "already_decided", by_name: "Dev", decision: "deny" });
  });

  it("tells a late decider the request ended another way", async () => {
    rpcResult = { data: { outcome: "request_closed", reason: "answered_locally" }, error: null };
    const res = await decide({ decision: "allow" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "request_closed", reason: "answered_locally" });
  });

  it("maps an unknown request and an ended session", async () => {
    rpcResult = { data: null, error: { message: "request_not_found" } };
    expect((await decide({ decision: "allow" })).status).toBe(404);
    rpcResult = { data: null, error: { message: "session_ended" } };
    expect((await decide({ decision: "allow" })).status).toBe(409);
  });

  it("refuses a decision on a sleeping session with session_sleeping", async () => {
    rpcResult = { data: null, error: { message: "session_sleeping" } };
    const res = await decide({ decision: "allow" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "session_sleeping" });
  });

  it("passes the mode a plan approval switches to, and refuses any other", async () => {
    rpcResult = { data: { outcome: "created" }, error: null };
    expect((await decide({ decision: "allow", permissionMode: "auto" })).status).toBe(201);
    expect(rpcCalls.at(-1)!.args).toMatchObject({ p_permission_mode: "auto" });
    for (const permissionMode of ["bypassPermissions", 3, "plan"]) {
      expect((await decide({ decision: "allow", permissionMode })).status).toBe(400);
    }
  });

  it("passes answers, a reason and a scope to the database", async () => {
    rpcResult = { data: { outcome: "created" }, error: null };
    expect((await decide({ decision: "allow", answers: { ["Q".repeat(1341)]: "A" } })).status).toBe(201);
    rpcCalls = [];
    const res = await decide({ decision: "allow", answers: { "Pick colors": ["Red", "Blue"], Size: "L" }, message: "  because  ", scope: "session" });
    expect(res.status).toBe(201);
    expect(rpcCalls[0]!.args).toMatchObject({ p_answers: { "Pick colors": ["Red", "Blue"], Size: "L" }, p_message: "because", p_scope: "session" });
  });

  it("sends null for the optional parts when a plain decision omits them", async () => {
    rpcResult = { data: { outcome: "created" }, error: null };
    await decide({ decision: "deny", message: "   " });
    expect(rpcCalls[0]!.args).toMatchObject({ p_answers: null, p_message: null, p_scope: null });
  });

  it("rejects malformed answers, a long reason or an unknown scope before any database call", async () => {
    const bad = [
      { answers: [1] },
      { answers: "x" },
      { answers: { Q: 3 } },
      { answers: { Q: [1] } },
      { answers: { Q: "x".repeat(2001) } },
      { answers: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`q${i}`, "a"])) },
      { message: 5 },
      { message: "x".repeat(2001) },
      { scope: "forever" },
    ];
    for (const extra of bad) expect((await decide({ decision: "allow", ...extra })).status).toBe(400);
    expect(rpcCalls).toEqual([]);
  });

  it("rejects a bad decision or request id before any database call", async () => {
    expect((await decide({ decision: "maybe" })).status).toBe(400);
    expect((await decide({ decision: "allow" }, "../x")).status).toBe(400);
    expect(rpcCalls).toEqual([]);
  });
});

describe("Stop", () => {
  it("queues one stop for any member and ignores a second while one waits", async () => {
    tables.sessions = [{ id: SESSION, workspace_id: WS, owner_user_id: "someone-else" }];
    const first = await routes.STOP(request("/x", {}));
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ stopId: "stop-1" });
    expect(rpcCalls[0]!.args).toMatchObject({ p_kind: "stop", p_author_user_id: "user-2" });

    tables.session_inputs = [{ id: "stop-1", session_id: SESSION, workspace_id: WS, kind: "stop", state: "queued" }];
    const second = await routes.STOP(request("/x", {}));
    expect(await second.json()).toEqual({ ok: true, already_requested: true, stopId: "stop-1", withdrawn: [] });
    expect(rpcCalls.length).toBe(1);
  });

  it("withdraws only the caller's queued messages, oldest first", async () => {
    tables.session_inputs = [
      { id: "a", session_id: SESSION, workspace_id: WS, author_user_id: "user-2", kind: "message", state: "queued", payload: { text: "one" } },
      { id: "b", session_id: SESSION, workspace_id: WS, author_user_id: "user-9", kind: "message", state: "queued", payload: { text: "theirs" } },
      { id: "c", session_id: SESSION, workspace_id: WS, author_user_id: "user-2", kind: "message", state: "delivering", payload: { text: "sent" } },
    ];
    rpcResult = { data: true, error: null };
    const res = await routes.STOP(request("/x", {}));
    expect(await res.json()).toEqual({ ok: true, stopId: "stop-1", withdrawn: [{ id: "a", text: "one" }] });
    expect(rpcCalls[0]!.args).toMatchObject({ p_input_id: "a", p_from: ["queued"], p_to: "cancelled" });
    expect(rpcCalls[1]!.args).toMatchObject({ p_kind: "stop" });
  });

  it("keeps the caller's queued messages when only a prompt is dismissed", async () => {
    tables.session_inputs = [{ id: "a", session_id: SESSION, workspace_id: WS, author_user_id: "user-2", kind: "message", state: "queued", payload: { text: "one" } }];
    const res = await routes.STOP(request("/x", { keepQueued: true }));
    expect(await res.json()).toEqual({ ok: true, stopId: "stop-1", withdrawn: [] });
    expect(rpcCalls.map((c) => c.args.p_kind ?? c.args.p_to)).toEqual(["stop"]);
  });

  it("leaves a message the host claimed first", async () => {
    tables.session_inputs = [{ id: "a", session_id: SESSION, workspace_id: WS, author_user_id: "user-2", kind: "message", state: "queued", payload: { text: "one" } }];
    rpcResult = { data: false, error: null };
    const res = await routes.STOP(request("/x", {}));
    expect(((await res.json()) as { withdrawn: unknown[] }).withdrawn).toEqual([]);
  });

  it("refuses a cloud session that is sleeping, and withdraws nothing", async () => {
    tables.sessions = [{ id: SESSION, workspace_id: WS, owner_user_id: "user-2", execution_target: "sandbox", status: "sleeping" }];
    tables.session_inputs = [{ id: "a", session_id: SESSION, workspace_id: WS, author_user_id: "user-2", kind: "message", state: "queued", payload: { text: "one" } }];
    const res = await routes.STOP(request("/x", {}));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "session_sleeping" });
    expect(rpcCalls).toEqual([]);
  });
});

describe("switching the mode", () => {
  const mode = (body: unknown) => routes.MODE(request("/x", body));
  const setHarness = (harness: string, extra: Row = {}) => {
    tables.sessions = [{ id: SESSION, workspace_id: WS, owner_user_id: "user-9", host_id: "host-1", status: "live", session_type: "interactive", harness, ...extra }];
  };

  it("queues a mode change from any member, with the author taken from the caller", async () => {
    setHarness("claude");
    rpcResult = { data: { id: "i1" }, error: null };
    expect((await mode({ permissionMode: "auto" })).status).toBe(201);
    expect(rpcCalls[0]).toEqual({ fn: "create_session_input", args: { p_session_id: SESSION, p_workspace_id: WS, p_author_user_id: "user-2", p_author_name: "Priya", p_kind: "set_mode", p_payload: { permissionMode: "auto" } } });
  });

  it("takes only the modes of the session's harness", async () => {
    setHarness("claude");
    for (const body of [{ permissionMode: "bypassPermissions" }, { permissionMode: "ask-for-approval" }, { approvalMode: "full-access" }, {}, { permissionMode: 3 }]) {
      expect((await mode(body)).status).toBe(400);
    }
    setHarness("codex");
    expect((await mode({ permissionMode: "acceptEdits" })).status).toBe(400);
    expect((await mode({ permissionMode: "plan", approvalMode: "approve-for-me" })).status).toBe(201);
    expect(rpcCalls.at(-1)!.args.p_payload).toEqual({ permissionMode: "plan", approvalMode: "approve-for-me" });
    expect(rpcCalls).toHaveLength(1);
  });

  it("queues a model and effort change from any member, and checks the effort against the model", async () => {
    setHarness("codex", { owner_user_id: "user-2", model: "gpt-6-sol", reasoning_effort: "ultra" });
    rpcResult = { data: { id: "i1" }, error: null };
    expect((await mode({ model: "gpt-6-luna" })).status).toBe(201);
    expect(rpcCalls.at(-1)!.args.p_payload).toEqual({ model: "gpt-6-luna", reasoningEffort: null });
    expect((await mode({ reasoningEffort: "high" })).status).toBe(201);
    expect(rpcCalls.at(-1)!.args.p_payload).toEqual({ model: "gpt-6-sol", reasoningEffort: "high" });
    expect((await mode({ model: null, reasoningEffort: null })).status).toBe(201);
    expect(rpcCalls.at(-1)!.args.p_payload).toEqual({ model: null, reasoningEffort: null });

    expect(((await (await mode({ model: "gpt-6-luna", reasoningEffort: "ultra" })).json()) as { error: string }).error).toBe("unknown_reasoning_effort");
    expect(((await (await mode({ model: "gpt-9" })).json()) as { error: string }).error).toBe("unknown_model");

    setHarness("codex", { owner_user_id: "user-9" });
    expect((await mode({ model: "gpt-6-sol" })).status).toBe(201);
  });

  it("keeps the old effort when the new model accepts it", async () => {
    setHarness("codex", { owner_user_id: "user-2", model: "gpt-6-sol", reasoning_effort: "high" });
    await mode({ model: "gpt-6-luna" });
    expect(rpcCalls.at(-1)!.args.p_payload).toEqual({ model: "gpt-6-luna", reasoningEffort: "high" });
  });

  it("refuses a missing, ended or routine session", async () => {
    tables.sessions = [];
    expect((await mode({ permissionMode: "plan" })).status).toBe(404);
    setHarness("claude", { status: "ended" });
    expect((await mode({ permissionMode: "plan" })).status).toBe(409);
    setHarness("claude", { session_type: "routine" });
    expect((await mode({ permissionMode: "plan" })).status).toBe(409);
    expect(rpcCalls).toEqual([]);
  });

  it("saves a sleeping session's model for the next wake, including for a teammate", async () => {
    setHarness("codex", { owner_user_id: "user-9", execution_target: "sandbox", status: "sleeping", model: "gpt-6-sol", reasoning_effort: "ultra" });
    expect((await mode({ model: "gpt-6-luna", reasoningEffort: "high" })).status).toBe(201);
    expect(tables.sessions![0]).toMatchObject({ status: "sleeping", model: "gpt-6-luna", reasoning_effort: "high" });
    expect(rpcCalls).toEqual([]);
    expect((await mode({ model: "gpt-6-luna", reasoningEffort: "ultra" })).status).toBe(400);
    expect(tables.sessions![0]!.reasoning_effort).toBe("high");
    expect((await mode({ model: null, reasoningEffort: null })).status).toBe(201);
    expect(tables.sessions![0]).toMatchObject({ model: null, reasoning_effort: null });
  });

  it("refuses a cloud session that is sleeping, since no run is there to switch", async () => {
    setHarness("claude", { execution_target: "sandbox", status: "sleeping" });
    const res = await mode({ permissionMode: "plan" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "session_sleeping" });
    expect(rpcCalls).toEqual([]);
  });
});

describe("host events", () => {
  const event = { sourceId: "perm:r1", kind: "permission_request", payload: { requestId: "r1" } };

  it("appends permission events from the session's host", async () => {
    rpcResult = { data: { last_seq: 4, inserted: 1 }, error: null };
    const res = await routes.HOST_EVENTS(request("/x", { hostId: "host-1", events: [event] }));
    expect(await res.json()).toEqual({ ok: true, last_seq: 4, inserted: 1 });
    expect(rpcCalls[0]!.args.p_events).toEqual([{ source_id: "perm:r1", kind: "permission_request", payload: { requestId: "r1" } }]);
  });

  it("accepts the early copy of a message that ends in a request", async () => {
    rpcResult = { data: { last_seq: 5, inserted: 1 }, error: null };
    const lead = { sourceId: "lead:m1", kind: "assistant_text", payload: { text: "I will run the tests.", preview: true } };
    expect((await routes.HOST_EVENTS(request("/x", { hostId: "host-1", events: [lead] }))).status).toBe(200);
    expect(rpcCalls[0]!.args.p_events).toEqual([{ source_id: "lead:m1", kind: "assistant_text", payload: { text: "I will run the tests.", preview: true } }]);
  });

  it("refuses other event kinds, other users and other hosts", async () => {
    const bad = await routes.HOST_EVENTS(request("/x", { hostId: "host-1", events: [{ ...event, kind: "user_message" }] }));
    expect(bad.status).toBe(400);

    tables.sessions = [{ id: SESSION, workspace_id: WS, owner_user_id: "someone-else", host_id: "host-1" }];
    expect((await routes.HOST_EVENTS(request("/x", { hostId: "host-1", events: [event] }))).status).toBe(403);

    tables.sessions = [{ id: SESSION, workspace_id: WS, owner_user_id: "user-2", host_id: "host-1" }];
    rpcResult = { data: null, error: { message: "foreign_host" } };
    expect((await routes.HOST_EVENTS(request("/x", { hostId: "host-9", events: [event] }))).status).toBe(403);
  });
});

describe("cloud host requests", () => {
  const CLOUD_WS = "11111111-1111-4111-8111-111111111111";
  const RUN = "22222222-2222-4222-8222-222222222222";
  const CLOUD_HOST = `cloud:${SESSION}`;
  const SECRET = "live-approvals-cloud-test-secret";
  const permission = { sourceId: "perm:r1", kind: "permission_request", payload: { requestId: "r1" } };
  let savedSecret: string | undefined;

  beforeAll(() => {
    savedSecret = process.env.SANDBOX_CALLBACK_SECRET;
    process.env.SANDBOX_CALLBACK_SECRET = SECRET;
  });
  afterAll(() => {
    if (savedSecret === undefined) delete process.env.SANDBOX_CALLBACK_SECRET;
    else process.env.SANDBOX_CALLBACK_SECRET = savedSecret;
  });

  const cloudRequest = (body: unknown) =>
    Object.assign(
      new Request("http://localhost/x", {
        method: "POST",
        headers: { authorization: `Bearer ${createAgentRunToken({ runId: parseAgentRunId(RUN), workspaceId: parseWorkspaceId(CLOUD_WS), expiresAt: Date.now() + 60_000, nonce: "n", scope: "host" }, SECRET)}` },
        body: JSON.stringify(body),
      }),
      { params: { id: CLOUD_WS, sessionId: SESSION } },
    ) as never;

  beforeEach(() => {
    tables.sessions = [{ id: SESSION, workspace_id: CLOUD_WS, owner_user_id: "user-2", execution_target: "sandbox", host_id: CLOUD_HOST, status: "live", last_seq: 0 }];
    tables.agent_runs = [{ id: RUN, workspace_id: CLOUD_WS, kind: "interactive", status: "running", session_id: SESSION }];
  });

  it("appends the sandbox's permission events under its cloud host id, and refuses another host", async () => {
    rpcResult = { data: { last_seq: 4, inserted: 1 }, error: null };
    const res = await routes.HOST_EVENTS(cloudRequest({ events: [permission] }));
    expect(res.status).toBe(200);
    expect(rpcCalls[0]).toMatchObject({ fn: "append_session_events", args: { p_session_id: SESSION, p_workspace_id: CLOUD_WS, p_host_id: CLOUD_HOST } });

    rpcCalls = [];
    const foreign = await routes.HOST_EVENTS(cloudRequest({ hostId: "host-1", events: [permission] }));
    expect(foreign.status).toBe(403);
    expect(rpcCalls).toEqual([]);
  });

  it("refuses a late append to a sleeping session with session_sleeping, so it cannot set the session live", async () => {
    rpcResult = { data: null, error: { message: "session_sleeping" } };
    const res = await routes.HOST_EVENTS(cloudRequest({ events: [permission] }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "session_sleeping" });
  });
});
