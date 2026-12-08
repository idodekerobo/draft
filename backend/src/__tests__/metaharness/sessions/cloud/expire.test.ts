import { describe, expect, it } from "bun:test";
import { CLOUD_SESSION_EXPIRY_MS, expireIdleCloudSessions } from "../../../../metaharness/sessions/cloud/expire";
import type { SandboxProvider, SandboxRef, SnapshotRef, VolumeRef } from "../../../../metaharness/sandbox/providers";
import { fakeClient, fakeDb, type FakeDb } from "../../../routines/fake-client";

type Row = Record<string, unknown>;

const WS = "workspace-1";
const NOW = new Date("2026-11-18T10:00:00.000Z");
const IDLE = "2026-10-01T00:00:00.000Z";
const FRESH = "2026-11-17T09:00:00.000Z";
const CUTOFF = new Date(NOW.getTime() - CLOUD_SESSION_EXPIRY_MS).toISOString();
const OP = "op-1";
const BACKOFF_BEFORE = new Date(NOW.getTime() - 6 * 60 * 60 * 1000).toISOString();

const volumeOf = (id: string): VolumeRef => ({ provider: "fly", id: `vol-${id}`, region: "iad" });
const snapshotOf = (id: string): SnapshotRef => ({ provider: "fly", id: `vs-${id}`, region: "iad", sizeGb: 10, createdAt: NOW.toISOString(), expiresAt: "2026-12-18T10:00:00.000Z" });

function session(id: string, overrides: Row = {}): Row {
  return {
    id,
    workspace_id: WS,
    execution_target: "sandbox",
    status: "sleeping",
    last_event_at: IDLE,
    started_at: IDLE,
    deleted_at: null,
    sandbox_volume: volumeOf(id),
    sandbox_snapshot: null,
    sandbox_op_id: null,
    sandbox_op_at: null,
    end_reason: null,
    ended_at: null,
    ...overrides,
  };
}

const lastActive = (row: Row) => (row.last_event_at ?? row.ended_at ?? row.started_at) as string;

/** The database's list and claim functions, as the migration defines them. */
function newDb(sessions: Row[], runs: Row[] = [], inputs: Row[] = []): FakeDb {
  const db = fakeDb({ sessions, agent_runs: runs, session_inputs: inputs, errors: [] });
  db.rpcs.list_expiring_cloud_sessions = (args) => ({
    data: db.tables.sessions!
      .filter((s) => s.execution_target === "sandbox" && s.sandbox_volume && !s.deleted_at && ["sleeping", "ended"].includes(s.status as string) && s.end_reason !== "cleared" && lastActive(s) < (args.p_cutoff as string) && (!s.sandbox_op_at || (s.sandbox_op_at as string) < BACKOFF_BEFORE))
      .sort((a, b) => lastActive(a).localeCompare(lastActive(b)))
      .slice(0, args.p_limit as number),
  });
  db.rpcs.claim_cloud_session_snapshot = (args) => {
    const s = db.tables.sessions!.find((row) => row.id === args.p_session_id);
    const waiting = db.tables.session_inputs!.some((i) => i.session_id === s?.id && ["queued", "delivering"].includes(i.state as string));
    const ok = s && s.sandbox_volume && !s.deleted_at && !s.sandbox_op_id && lastActive(s) < (args.p_cutoff as string) && ((s.status === "sleeping" && !waiting) || s.status === "ended");
    if (!ok) return { data: false };
    if (s.status === "sleeping") Object.assign(s, { end_reason: "expired" });
    Object.assign(s, { status: "ended", ended_at: s.ended_at ?? NOW.toISOString(), sandbox_op_id: args.p_op_id, sandbox_op_at: NOW.toISOString() });
    return { data: true };
  };
  return db;
}

function fakeProvider(options: { snapshotFails?: boolean; volumeDeleteFails?: boolean; noSnapshots?: boolean } = {}) {
  const calls: string[] = [];
  const provider: SandboxProvider = {
    async create() { throw new Error("unused"); },
    async start() { throw new Error("unused"); },
    async stop() { throw new Error("unused"); },
    async destroy(ref: SandboxRef) { calls.push(`destroy:${ref.volume?.id}`); },
    async destroyMachine(ref: SandboxRef) { calls.push(`destroyMachine:${ref.machine}`); },
    async status() { return "stopped"; },
    ...(options.noSnapshots ? {} : {
      async snapshotVolume(volume: VolumeRef) {
        calls.push(`snapshot:${volume.id}`);
        if (options.snapshotFails) throw new Error("Fly returned 500");
        return snapshotOf(volume.id.replace("vol-", ""));
      },
      async destroyVolume(volume: VolumeRef) {
        calls.push(`destroyVolume:${volume.id}`);
        if (options.volumeDeleteFails) throw new Error("Fly returned 500");
      },
    }),
  };
  return { provider, calls };
}

const sweep = (db: FakeDb, provider: SandboxProvider) => expireIdleCloudSessions({ client: fakeClient(db), provider, now: () => NOW, newId: () => OP });
const byId = (db: FakeDb, id: string) => db.tables.sessions!.find((row) => row.id === id)!;
const errorCodes = (db: FakeDb) => db.tables.errors!.map((row) => (row.detail_json as { code?: string }).code);

describe("expireIdleCloudSessions", () => {
  it("snapshots the volume of an idle sleeping session before deleting it, and ends the session as expired", async () => {
    const db = newDb([session("s1")], [{ id: "r1", session_id: "s1", sandbox_machine_id: "m1", created_at: IDLE }]);
    const { provider, calls } = fakeProvider();

    expect(await sweep(db, provider)).toEqual({ expired: 1, skipped: 0, failed: 0 });
    expect(calls).toEqual(["destroyMachine:m1", "snapshot:vol-s1", "destroyVolume:vol-s1"]);
    expect(byId(db, "s1")).toMatchObject({ status: "ended", end_reason: "expired", sandbox_volume: null, sandbox_snapshot: snapshotOf("s1"), sandbox_op_id: null });
    expect(db.rpcCalls.find((c) => c.name === "list_expiring_cloud_sessions")?.args).toEqual({ p_cutoff: CUTOFF, p_limit: 10 });
  });

  it("moves an ended session's kept volume to a snapshot and keeps its end reason", async () => {
    const db = newDb([session("e1", { status: "ended", end_reason: "exited", ended_at: IDLE })]);
    const { provider } = fakeProvider();

    expect((await sweep(db, provider)).expired).toBe(1);
    expect(byId(db, "e1")).toMatchObject({ status: "ended", end_reason: "exited", sandbox_volume: null, sandbox_snapshot: snapshotOf("e1") });
  });

  it("keeps the volume and releases the lock when the snapshot fails", async () => {
    const db = newDb([session("s1")]);
    const { provider, calls } = fakeProvider({ snapshotFails: true });

    expect(await sweep(db, provider)).toEqual({ expired: 0, skipped: 0, failed: 1 });
    expect(calls).not.toContain("destroyVolume:vol-s1");
    expect(byId(db, "s1")).toMatchObject({ sandbox_volume: volumeOf("s1"), sandbox_snapshot: null, sandbox_op_id: null });
    expect(errorCodes(db)).toEqual(["volume_snapshot_failed"]);
  });

  it("reuses a snapshot an earlier sweep saved, and only deletes the volume", async () => {
    const db = newDb([session("e1", { status: "ended", end_reason: "expired", ended_at: IDLE, sandbox_snapshot: snapshotOf("e1") })]);
    const { provider, calls } = fakeProvider();

    expect((await sweep(db, provider)).expired).toBe(1);
    expect(calls).toEqual(["destroyVolume:vol-e1"]);
    expect(byId(db, "e1")).toMatchObject({ sandbox_volume: null, sandbox_snapshot: snapshotOf("e1") });
  });

  it("keeps the saved snapshot and the volume ref when the volume delete fails, for the next sweep", async () => {
    const db = newDb([session("s1")]);
    const { provider } = fakeProvider({ volumeDeleteFails: true });

    expect((await sweep(db, provider)).failed).toBe(1);
    expect(byId(db, "s1")).toMatchObject({ sandbox_volume: volumeOf("s1"), sandbox_snapshot: snapshotOf("s1"), sandbox_op_id: null });
    expect(errorCodes(db)).toEqual(["sandbox_destroy_failed"]);
  });

  it("skips a session whose claim is refused, such as one resumed after the read, and touches nothing", async () => {
    const db = newDb([session("s1")]);
    db.rpcs.claim_cloud_session_snapshot = () => ({ data: false });
    const { provider, calls } = fakeProvider();

    expect(await sweep(db, provider)).toEqual({ expired: 0, skipped: 1, failed: 0 });
    expect(calls).toEqual([]);
  });

  it("leaves a sleeping session with a message waiting, fresh sessions, deleted ones and cleared ones", async () => {
    const db = newDb(
      [session("waiting"), session("fresh", { last_event_at: FRESH }), session("deleted", { deleted_at: IDLE }), session("cleared", { status: "ended", end_reason: "cleared" })],
      [],
      [{ id: "i1", session_id: "waiting", state: "queued" }],
    );
    const { provider, calls } = fakeProvider();

    expect(await sweep(db, provider)).toEqual({ expired: 0, skipped: 1, failed: 0 });
    expect(calls).toEqual([]);
  });

  it("deletes the volume outright when the provider cannot snapshot", async () => {
    const db = newDb([session("s1")]);
    const { provider, calls } = fakeProvider({ noSnapshots: true });

    expect((await sweep(db, provider)).expired).toBe(1);
    expect(calls).toEqual(["destroy:vol-s1"]);
    expect(byId(db, "s1")).toMatchObject({ sandbox_volume: null, sandbox_snapshot: null, sandbox_op_id: null });
  });

  it("records a session with no valid volume ref, and claims nothing", async () => {
    const db = newDb([session("s1", { sandbox_volume: { provider: "fly" } })]);
    const { provider, calls } = fakeProvider();

    expect((await sweep(db, provider)).failed).toBe(1);
    expect(calls).toEqual([]);
    expect(db.rpcCalls.some((c) => c.name === "claim_cloud_session_snapshot")).toBe(false);
  });

  it("throws when the list fails, so the tick records it", async () => {
    const db = newDb([]);
    db.rpcs.list_expiring_cloud_sessions = () => ({ error: { message: "db down" } });
    await expect(sweep(db, fakeProvider().provider)).rejects.toMatchObject({ message: "db down" });
  });
});

describe("expireIdleCloudSessions after a resume", () => {
  it("takes a new snapshot when the saved one is older than the session's last activity, so later work is kept", async () => {
    const stale = { ...snapshotOf("e1"), id: "vs-old", createdAt: "2026-09-01T00:00:00.000Z" };
    const db = newDb([session("e1", { status: "ended", end_reason: "exited", ended_at: IDLE, sandbox_snapshot: stale })]);
    const { provider, calls } = fakeProvider();

    expect((await sweep(db, provider)).expired).toBe(1);
    expect(calls).toEqual(["snapshot:vol-e1", "destroyVolume:vol-e1"]);
    expect(byId(db, "e1")).toMatchObject({ sandbox_volume: null, sandbox_snapshot: snapshotOf("e1") });
  });

  it("keeps the volume when its lock was taken over before the delete", async () => {
    const db = newDb([session("s1")]);
    const { provider, calls } = fakeProvider();
    const snapshot = provider.snapshotVolume!;
    provider.snapshotVolume = async (volume) => {
      const made = await snapshot(volume);
      byId(db, "s1").sandbox_op_id = "someone-else";
      return made;
    };

    expect((await sweep(db, provider)).failed).toBe(1);
    expect(calls).not.toContain("destroyVolume:vol-s1");
    expect(byId(db, "s1").sandbox_volume).toEqual(volumeOf("s1"));
  });

  it("waits before it tries a session whose expiry failed again", async () => {
    const db = newDb([session("s1")]);
    const failing = fakeProvider({ snapshotFails: true });
    expect((await sweep(db, failing.provider)).failed).toBe(1);
    expect(byId(db, "s1")).toMatchObject({ sandbox_op_id: null, sandbox_op_at: NOW.toISOString() });

    const { provider, calls } = fakeProvider();
    expect(await sweep(db, provider)).toEqual({ expired: 0, skipped: 0, failed: 0 });
    expect(calls).toEqual([]);
  });
});
