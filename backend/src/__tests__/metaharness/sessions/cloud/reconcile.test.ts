import { describe, expect, it, mock } from "bun:test";
import { reconcileCloudSessions } from "../../../../metaharness/sessions/cloud/reconcile";
import type { SandboxProvider, SandboxRef } from "../../../../metaharness/sandbox/providers";
import { fakeClient, fakeDb, failingOn, type FakeDb } from "../../../routines/fake-client";

type Row = Record<string, unknown>;

const WS = "ws-1";
const NOW = new Date("2026-11-18T10:00:00.000Z");
/** An hour before now: past every timeout of a start attempt or a silent host. */
const LONG_AGO = "2026-11-18T09:00:00.000Z";
/** Five minutes before now: inside the grace. */
const RECENT = "2026-11-18T09:55:00.000Z";
const VOLUME_OF = (id: string) => ({ provider: "fly", id: `vol-${id}`, region: "iad" });

function session(id: string, overrides: Row = {}): Row {
  return {
    id,
    workspace_id: WS,
    execution_target: "sandbox",
    session_type: "interactive",
    status: "host_offline",
    last_seen: LONG_AGO,
    attempt_started_at: LONG_AGO,
    wake_run_id: null,
    deleted_at: null,
    sandbox_volume: VOLUME_OF(id),
    ...overrides,
  };
}

function run(sessionId: string, overrides: Row = {}): Row {
  return {
    id: `run-${sessionId}`,
    workspace_id: WS,
    session_id: sessionId,
    status: "running",
    sandbox_machine_id: `machine-${sessionId}`,
    created_at: LONG_AGO,
    ...overrides,
  };
}

function input(sessionId: string, state: string): Row {
  return { id: crypto.randomUUID(), session_id: sessionId, workspace_id: WS, kind: "message", state };
}

type MachineState = "running" | "stopped" | "missing";

/** A provider that answers each machine's state from a map. A machine in `statusFails` or `destroyFails` makes that call throw. */
function fakeProvider(options: { states?: Record<string, MachineState>; statusFails?: string[]; destroyFails?: string[]; onStatus?: () => void } = {}) {
  const statusCalls: SandboxRef[] = [];
  const destroyed: SandboxRef[] = [];
  const destroyedMachines: SandboxRef[] = [];
  const provider: SandboxProvider = {
    async create() {
      throw new Error("not used by the reconcile sweep");
    },
    async start() {
      throw new Error("not used by the reconcile sweep");
    },
    async stop() {
      throw new Error("not used by the reconcile sweep");
    },
    async destroy(ref) {
      if (options.destroyFails?.includes(ref.machine)) throw new Error("Fly is unavailable");
      destroyed.push(ref);
    },
    async destroyMachine(ref) {
      destroyedMachines.push(ref);
    },
    async status(ref) {
      statusCalls.push(ref);
      options.onStatus?.();
      if (options.statusFails?.includes(ref.machine)) throw new Error("Fly returned 503");
      return options.states?.[ref.machine] ?? "running";
    },
  };
  return { provider, destroyed, destroyedMachines, statusCalls };
}

function deps(db: FakeDb, provider: SandboxProvider, wake = mock(async () => ({ status: "woken" }))) {
  return { client: fakeClient(db), provider, providerName: "fly", wake, now: () => NOW };
}

const byId = (db: FakeDb) => Object.fromEntries(db.tables.sessions!.map((row) => [row.id, row]));
const runById = (db: FakeDb, id: string) => db.tables.agent_runs!.find((row) => row.id === id);
const errorRows = (db: FakeDb) => db.tables.errors!;
const errorCodes = (db: FakeDb) => errorRows(db).map((row) => (row.detail_json as { code?: string }).code);

/** A run that slept, so its session has history. Older than every attempt in these tests. */
const sleptRun = (sessionId: string): Row => run(sessionId, { id: `slept-${sessionId}`, status: "succeeded", sleep_committed_at: "2026-11-18T07:30:00.000Z", sandbox_machine_id: `old-${sessionId}`, created_at: "2026-11-18T07:00:00.000Z" });

const seconds = (value: unknown) => Number(String(value).split(" ")[0]) * 1000;

/** What recover_stuck_cloud_start does, against the fake tables. The real function has its own database tests. */
function recoverRpc(db: FakeDb) {
  return (args: Record<string, unknown>) => {
    const session = db.tables.sessions!.find((row) => row.id === args.p_session_id);
    if (!session || !["starting", "host_offline"].includes(session.status as string)) return { data: "skipped" };
    if (session.attempt_started_at !== args.p_attempt_started_at || (session.wake_run_id ?? null) !== (args.p_wake_run_id ?? null)) return { data: "skipped" };
    const hasHistory = db.tables.agent_runs!.some((row) => row.session_id === session.id && row.sleep_committed_at);
    const timeout = seconds(hasHistory ? args.p_wake_timeout : args.p_first_start_timeout);
    if (Date.parse(session.attempt_started_at as string) > NOW.getTime() - timeout) return { data: "skipped" };
    for (const row of db.tables.agent_runs!) {
      if (row.session_id === session.id && ["queued", "preparing", "running"].includes(row.status as string)) Object.assign(row, { status: "failed", failure_code: "host_lost", failure_detail: args.p_detail });
    }
    if (hasHistory && session.sandbox_volume) {
      Object.assign(session, { status: "sleeping", waking: false });
      return { data: "slept" };
    }
    Object.assign(session, { status: "ended", end_reason: "start_failed", waking: false });
    for (const row of db.tables.session_inputs!) {
      if (row.session_id === session.id && ["queued", "delivering"].includes(row.state as string)) Object.assign(row, { state: "failed", reason: "session_ended" });
    }
    return { data: "ended" };
  };
}

function stuckDb(tables: Record<string, Row[]>) {
  const db = fakeDb({ session_inputs: [], errors: [], agent_runs: [], ...tables });
  db.rpcs.recover_stuck_cloud_start = recoverRpc(db);
  return db;
}

describe("reconcileCloudSessions: stuck start attempts", () => {
  it("leaves a delegated session that was woken seconds ago, though it first started long ago", async () => {
    const db = stuckDb({
      sessions: [session("s1", { status: "starting", waking: true, wake_run_id: "wake-1", started_at: LONG_AGO, attempt_started_at: "2026-11-18T09:59:54.000Z", last_seen: "2026-11-18T09:59:54.000Z" })],
      agent_runs: [sleptRun("s1")],
      session_inputs: [input("s1", "queued")],
    });
    const { provider, statusCalls } = fakeProvider();

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result.startsRecovered).toBe(0);
    expect(statusCalls).toEqual([]);
    expect(byId(db).s1).toMatchObject({ status: "starting" });
    expect(db.tables.session_inputs![0]).toMatchObject({ state: "queued" });
    expect(db.rpcCalls.map((call) => call.name)).not.toContain("recover_stuck_cloud_start");
  });

  it("ends a first start that has not got going after three minutes, fails its message and records an error", async () => {
    const db = stuckDb({ sessions: [session("s1", { status: "starting", sandbox_volume: null, attempt_started_at: "2026-11-18T09:56:00.000Z" })], session_inputs: [input("s1", "queued")] });
    const { provider } = fakeProvider();

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toEqual({ startsRecovered: 1, volumesDestroyed: 0, machinesReleased: 0, seedsRemoved: 0, failed: 0 });
    expect(byId(db).s1).toMatchObject({ status: "ended", end_reason: "start_failed" });
    expect(db.tables.session_inputs![0]).toMatchObject({ state: "failed", reason: "session_ended" });
    expect(errorCodes(db)).toEqual(["cloud_start_timed_out"]);
  });

  it("leaves a first start younger than three minutes", async () => {
    const db = stuckDb({ sessions: [session("s1", { status: "starting", attempt_started_at: "2026-11-18T09:58:00.000Z" })] });
    const { provider } = fakeProvider();

    expect((await reconcileCloudSessions(deps(db, provider))).startsRecovered).toBe(0);
    expect(byId(db).s1).toMatchObject({ status: "starting" });
  });

  it("puts a session with history back to sleep when its wake machine is gone, and wakes it for its waiting message", async () => {
    const db = stuckDb({
      sessions: [session("s1", { status: "starting", waking: true, wake_run_id: "run-s1", attempt_started_at: "2026-11-18T09:45:00.000Z" })],
      agent_runs: [sleptRun("s1"), run("s1", { created_at: "2026-11-18T09:45:01.000Z" })],
      session_inputs: [input("s1", "queued")],
    });
    const { provider } = fakeProvider({ states: { "machine-s1": "missing" } });
    const wake = mock(async () => ({ status: "woken" }));

    const result = await reconcileCloudSessions(deps(db, provider, wake));

    expect(result.startsRecovered).toBe(1);
    expect(runById(db, "run-s1")).toMatchObject({ status: "failed", failure_code: "host_lost" });
    expect(byId(db).s1).toMatchObject({ status: "sleeping", waking: false });
    expect(wake).toHaveBeenCalledWith({ workspaceId: WS, sessionId: "s1" });
    expect(errorCodes(db)).toEqual(["cloud_wake_timed_out"]);
    expect(errorRows(db)[0]!.detail_json).toMatchObject({ machine_state: "missing" });
  });

  it("treats a stopped machine the same way as a missing one", async () => {
    const db = stuckDb({ sessions: [session("s1")], agent_runs: [sleptRun("s1"), run("s1")] });
    const { provider } = fakeProvider({ states: { "machine-s1": "stopped" } });

    await reconcileCloudSessions(deps(db, provider));

    expect(byId(db).s1).toMatchObject({ status: "sleeping" });
    expect(errorRows(db)[0]!.detail_json).toMatchObject({ machine_state: "stopped" });
  });

  it("recovers a wake whose run was never created, without asking the provider", async () => {
    const db = stuckDb({ sessions: [session("s1", { status: "starting", wake_run_id: "lost-run", attempt_started_at: "2026-11-18T09:45:00.000Z" })], agent_runs: [sleptRun("s1")] });
    const { provider, statusCalls } = fakeProvider();

    await reconcileCloudSessions(deps(db, provider));

    expect(statusCalls).toEqual([]);
    expect(byId(db).s1).toMatchObject({ status: "sleeping" });
  });

  it("gives a session with history ten minutes before it counts as stuck", async () => {
    const db = stuckDb({ sessions: [session("s1", { attempt_started_at: RECENT })], agent_runs: [sleptRun("s1"), run("s1", { created_at: RECENT })] });
    const { provider, statusCalls } = fakeProvider({ states: { "machine-s1": "missing" } });

    expect((await reconcileCloudSessions(deps(db, provider))).startsRecovered).toBe(0);
    expect(statusCalls).toEqual([]);
    expect(byId(db).s1).toMatchObject({ status: "host_offline" });
  });

  it("ends a session with history that has no volume to wake on", async () => {
    const db = stuckDb({ sessions: [session("s1", { sandbox_volume: null })], agent_runs: [sleptRun("s1"), run("s1")] });
    const { provider } = fakeProvider({ states: { "machine-s1": "missing" } });

    await reconcileCloudSessions(deps(db, provider));

    expect(byId(db).s1).toMatchObject({ status: "ended", end_reason: "start_failed" });
  });

  it("leaves a running machine whose host was heard from in the last ten minutes", async () => {
    const db = stuckDb({ sessions: [session("s1", { last_seen: RECENT })], agent_runs: [sleptRun("s1"), run("s1")] });
    const { provider, destroyedMachines } = fakeProvider({ states: { "machine-s1": "running" } });

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 0, machinesReleased: 0, seedsRemoved: 0, failed: 0 });
    expect(destroyedMachines).toEqual([]);
    expect(runById(db, "run-s1")).toMatchObject({ status: "running" });
    expect(errorRows(db)).toEqual([]);
  });

  it("removes a running machine whose host has been silent for ten minutes, keeping its volume, then recovers", async () => {
    const db = stuckDb({ sessions: [session("s1", { last_seen: LONG_AGO })], agent_runs: [sleptRun("s1"), run("s1")] });
    const { provider, destroyedMachines, destroyed } = fakeProvider({ states: { "machine-s1": "running" } });

    await reconcileCloudSessions(deps(db, provider));

    expect(destroyedMachines.map((ref) => ref.machine)).toEqual(["machine-s1"]);
    expect(destroyed).toEqual([]);
    expect(byId(db).s1).toMatchObject({ status: "sleeping" });
  });

  it("changes nothing when a newer attempt began after the session was read", async () => {
    const db = stuckDb({ sessions: [session("s1")], agent_runs: [sleptRun("s1"), run("s1")] });
    const { provider } = fakeProvider({
      states: { "machine-s1": "missing" },
      // A wake claims the session while the provider is asked about the old machine.
      onStatus: () => Object.assign(byId(db).s1!, { status: "starting", attempt_started_at: NOW.toISOString(), wake_run_id: "newer" }),
    });

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result.startsRecovered).toBe(0);
    expect(byId(db).s1).toMatchObject({ status: "starting", wake_run_id: "newer" });
    expect(errorRows(db)).toEqual([]);
  });

  it("ignores live sessions, routine sessions, and sessions that are not cloud", async () => {
    const db = stuckDb({
      sessions: [
        session("live", { status: "live" }),
        session("routine", { status: "starting", session_type: "routine" }),
        session("local", { execution_target: "host", status: "host_offline" }),
      ],
      agent_runs: [run("live"), run("routine"), run("local")],
    });
    const { provider, statusCalls } = fakeProvider({ states: { "machine-live": "missing", "machine-routine": "missing", "machine-local": "missing" } });

    expect((await reconcileCloudSessions(deps(db, provider))).startsRecovered).toBe(0);
    expect(statusCalls).toEqual([]);
    expect(byId(db).routine).toMatchObject({ status: "starting" });
  });

  it("records a failed machine read, and keeps sweeping the other sessions", async () => {
    const db = stuckDb({ sessions: [session("s1"), session("s2")], agent_runs: [sleptRun("s1"), run("s1"), sleptRun("s2"), run("s2")] });
    const { provider } = fakeProvider({ states: { "machine-s2": "missing" }, statusFails: ["machine-s1"] });

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toEqual({ startsRecovered: 1, volumesDestroyed: 0, machinesReleased: 0, seedsRemoved: 0, failed: 1 });
    expect(byId(db).s1).toMatchObject({ status: "host_offline" });
    expect(runById(db, "run-s1")).toMatchObject({ status: "running" });
    expect(byId(db).s2).toMatchObject({ status: "sleeping" });
    const failure = errorRows(db).find((row) => row.session_id === "s1");
    expect(failure).toMatchObject({ agent_run_id: "run-s1" });
    expect(failure!.detail_json).toMatchObject({ code: "host_status_failed" });
  });

  it("records a failed run read for a stuck session, and sweeps on", async () => {
    const db = stuckDb({ sessions: [session("s1")], agent_runs: [run("s1")] });
    const client = failingOn(fakeClient(db), "agent_runs", "runs down");
    const { provider } = fakeProvider({ states: { "machine-s1": "missing" } });

    const result = await reconcileCloudSessions({ ...deps(db, provider), client });

    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 0, machinesReleased: 0, seedsRemoved: 0, failed: 1 });
    expect(errorCodes(db)).toEqual(["start_recovery_failed"]);
  });

  it("records a failed recovery call", async () => {
    const db = stuckDb({ sessions: [session("s1")], agent_runs: [run("s1")] });
    db.rpcs.recover_stuck_cloud_start = () => ({ error: { message: "db down" } });
    const { provider } = fakeProvider({ states: { "machine-s1": "missing" } });

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result.failed).toBe(1);
    expect(errorCodes(db)).toEqual(["start_recovery_failed"]);
  });
});

describe("reconcileCloudSessions: leaked volumes", () => {
  it("destroys the machine and volume of a deleted session, then clears its volume ref", async () => {
    const db = fakeDb({
      sessions: [session("e1", { status: "ended", end_reason: "start_failed", deleted_at: LONG_AGO })],
      agent_runs: [run("e1")],
      session_inputs: [],
      errors: [],
    });
    const { provider, destroyed } = fakeProvider();

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 1, machinesReleased: 0, seedsRemoved: 0, failed: 0 });
    expect(destroyed).toEqual([{ provider: "fly", machine: "machine-e1", volume: VOLUME_OF("e1") }]);
    expect(byId(db).e1).toMatchObject({ status: "ended", sandbox_volume: null });
    expect(errorRows(db)).toEqual([]);
  });

  it("destroys only the volume of a deleted session with no machine on record", async () => {
    const db = fakeDb({
      sessions: [session("e1", { status: "ended", deleted_at: LONG_AGO })],
      agent_runs: [run("e1", { sandbox_machine_id: null })],
      session_inputs: [],
      errors: [],
    });
    const { provider, destroyed } = fakeProvider();

    await reconcileCloudSessions(deps(db, provider));

    expect(destroyed).toEqual([{ provider: "fly", machine: "", volume: VOLUME_OF("e1") }]);
    expect(byId(db).e1).toMatchObject({ sandbox_volume: null });
  });

  it("records a failed destroy, keeps the volume ref, and destroys the next session", async () => {
    const db = fakeDb({
      sessions: [session("e1", { status: "ended", deleted_at: LONG_AGO }), session("e2", { status: "ended", deleted_at: LONG_AGO })],
      agent_runs: [run("e1"), run("e2")],
      session_inputs: [],
      errors: [],
    });
    const { provider, destroyed } = fakeProvider({ destroyFails: ["machine-e1"] });

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 1, machinesReleased: 0, seedsRemoved: 0, failed: 1 });
    expect(destroyed.map((ref) => ref.machine)).toEqual(["machine-e2"]);
    expect(byId(db).e1).toMatchObject({ sandbox_volume: VOLUME_OF("e1") });
    expect(byId(db).e2).toMatchObject({ sandbox_volume: null });
    expect(errorRows(db)[0]).toMatchObject({ session_id: "e1", operation: "execution" });
    expect(errorRows(db)[0]!.detail_json).toMatchObject({ code: "sandbox_destroy_failed", volume_id: "vol-e1" });
  });

  it("records a volume ref that is not valid, and destroys nothing for it", async () => {
    const db = fakeDb({
      sessions: [session("e1", { status: "ended", deleted_at: LONG_AGO, sandbox_volume: { provider: "fly" } })],
      agent_runs: [run("e1")],
      session_inputs: [],
      errors: [],
    });
    const { provider, destroyed } = fakeProvider();

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 0, machinesReleased: 0, seedsRemoved: 0, failed: 1 });
    expect(destroyed).toEqual([]);
    expect(errorCodes(db)).toEqual(["sandbox_volume_invalid"]);
  });

  it("leaves sessions without a volume, and sleeping sessions, to their own paths", async () => {
    const db = fakeDb({
      sessions: [
        session("none", { status: "ended", sandbox_volume: null }),
        session("asleep", { status: "sleeping" }),
      ],
      agent_runs: [run("none"), run("asleep")],
      session_inputs: [],
      errors: [],
    });
    const { provider, destroyed } = fakeProvider();

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 0, machinesReleased: 0, seedsRemoved: 0, failed: 0 });
    expect(destroyed).toEqual([]);
    expect(byId(db).asleep).toMatchObject({ status: "sleeping", sandbox_volume: VOLUME_OF("asleep") });
  });

  it("takes at most 50 deleted sessions per sweep", async () => {
    const ids = Array.from({ length: 52 }, (_, index) => `e${String(index).padStart(2, "0")}`);
    const db = fakeDb({
      sessions: ids.map((id) => session(id, { status: "ended", deleted_at: LONG_AGO })),
      agent_runs: ids.map((id) => run(id)),
      session_inputs: [],
      errors: [],
    });
    const { provider, destroyed } = fakeProvider();

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result.volumesDestroyed).toBe(50);
    expect(destroyed).toHaveLength(50);
    expect(db.tables.sessions!.filter((row) => row.sandbox_volume !== null)).toHaveLength(2);
  });

  it("destroys the volume of a cleared session", async () => {
    const db = fakeDb({ sessions: [session("c1", { status: "ended", end_reason: "cleared" })], agent_runs: [run("c1")], session_inputs: [], errors: [] });
    const { provider, destroyed, destroyedMachines } = fakeProvider();

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toMatchObject({ volumesDestroyed: 1, machinesReleased: 0 });
    expect(destroyed.map((ref) => ref.machine)).toEqual(["machine-c1"]);
    expect(destroyedMachines).toEqual([]);
  });
});

describe("reconcileCloudSessions: ended sessions keep their volume", () => {
  it("removes the machine of an ended session, keeps its volume, and marks it released", async () => {
    const db = fakeDb({ sessions: [session("k1", { status: "ended", end_reason: "exited" })], agent_runs: [run("k1")], session_inputs: [], errors: [] });
    const { provider, destroyed, destroyedMachines } = fakeProvider({ states: { "machine-k1": "stopped" } });

    const result = await reconcileCloudSessions({ ...deps(db, provider), now: () => NOW });

    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 0, machinesReleased: 1, seedsRemoved: 0, failed: 0 });
    expect(destroyed).toEqual([]);
    expect(destroyedMachines.map((ref) => ref.machine)).toEqual(["machine-k1"]);
    expect(byId(db).k1).toMatchObject({ sandbox_volume: VOLUME_OF("k1") });
    expect(byId(db).k1!.sandbox_machine_released_at).toBeString();
  });

  it("marks a session released without a call when its machine is already gone", async () => {
    const db = fakeDb({ sessions: [session("k1", { status: "ended" })], agent_runs: [run("k1")], session_inputs: [], errors: [] });
    const { provider, destroyedMachines } = fakeProvider({ states: { "machine-k1": "missing" } });

    expect((await reconcileCloudSessions(deps(db, provider))).machinesReleased).toBe(1);
    expect(destroyedMachines).toEqual([]);
    expect(byId(db).k1!.sandbox_machine_released_at).toBeString();
  });

  it("skips sessions already released, so they never fill the batch", async () => {
    const released = Array.from({ length: 60 }, (_, index) => session(`r${index}`, { status: "ended", sandbox_machine_released_at: LONG_AGO }));
    const db = fakeDb({ sessions: [...released, session("k1", { status: "ended" })], agent_runs: [run("k1")], session_inputs: [], errors: [] });
    const { provider, destroyedMachines } = fakeProvider({ states: { "machine-k1": "stopped" } });

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result.machinesReleased).toBe(1);
    expect(destroyedMachines.map((ref) => ref.machine)).toEqual(["machine-k1"]);
  });

  it("records a failed release and leaves the session unmarked for the next sweep", async () => {
    const db = fakeDb({ sessions: [session("k1", { status: "ended" })], agent_runs: [run("k1")], session_inputs: [], errors: [] });
    const { provider } = fakeProvider({ statusFails: ["machine-k1"] });

    const result = await reconcileCloudSessions(deps(db, provider));

    expect(result).toMatchObject({ machinesReleased: 0, failed: 1 });
    expect(byId(db).k1!.sandbox_machine_released_at ?? null).toBeNull();
    expect(errorCodes(db)).toEqual(["machine_release_failed"]);
  });
});

describe("reconcileCloudSessions: folder snapshots no session needs", () => {
  const KEY = (id: string) => `${WS}/${id}/seed.tar.gz`;
  /** The snapshot store the sweep deletes from. A key in `failing` makes its delete throw. */
  function snapshots(failing = false) {
    const removed: string[][] = [];
    return {
      removed,
      store: {
        exists: async () => true,
        downloadUrl: async () => "unused",
        remove: async (keys: string[]) => {
          if (failing) throw new Error("storage 503");
          removed.push(keys);
        },
      },
    };
  }
  /** The sweep's query returns the names it is given, and records the arguments it was called with. */
  function stale(db: FakeDb, names: string[]) {
    const calls: Array<Record<string, unknown>> = [];
    db.rpcs.list_stale_session_seeds = (args) => {
      calls.push(args);
      return { data: names.map((object_name) => ({ object_name })), error: null };
    };
    return calls;
  }

  it("deletes the snapshots the database names, and asks for them a batch at a time, a day past the orphan cutoff", async () => {
    const db = fakeDb({ sessions: [], agent_runs: [], errors: [] });
    const calls = stale(db, [KEY("s1"), KEY("s2")]);
    const store = snapshots();

    const result = await reconcileCloudSessions({ ...deps(db, fakeProvider().provider), snapshots: store.store });

    expect(calls).toEqual([{ p_orphan_before: "2026-11-17T10:00:00.000Z", p_limit: 50 }]);
    expect(store.removed).toEqual([[KEY("s1"), KEY("s2")]]);
    expect(result).toEqual({ startsRecovered: 0, volumesDestroyed: 0, machinesReleased: 0, seedsRemoved: 2, failed: 0 });
  });

  it("deletes nothing and touches no storage when the database names no snapshot", async () => {
    const db = fakeDb({ sessions: [], agent_runs: [], errors: [] });
    stale(db, []);
    const store = snapshots();

    const result = await reconcileCloudSessions({ ...deps(db, fakeProvider().provider), snapshots: store.store });

    expect(store.removed).toEqual([]);
    expect(result.seedsRemoved).toBe(0);
  });

  it("records a failed listing and a failed delete, and reports each as a failure", async () => {
    const listing = fakeDb({ sessions: [], agent_runs: [], errors: [] });
    listing.rpcs.list_stale_session_seeds = () => ({ data: null, error: { message: "rpc down" } });
    const listed = await reconcileCloudSessions({ ...deps(listing, fakeProvider().provider), snapshots: snapshots().store });
    expect(listed.failed).toBe(1);
    expect(errorCodes(listing)).toEqual(["seed_sweep_failed"]);

    const deleting = fakeDb({ sessions: [], agent_runs: [], errors: [] });
    stale(deleting, [KEY("s1")]);
    const removed = await reconcileCloudSessions({ ...deps(deleting, fakeProvider().provider), snapshots: snapshots(true).store });
    expect(removed).toMatchObject({ seedsRemoved: 0, failed: 1 });
    expect(errorCodes(deleting)).toEqual(["seed_sweep_remove_failed"]);
  });
});
