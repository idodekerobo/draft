import { describe, expect, it } from "bun:test";
import { restoreCloudSessionDisk } from "../../../../metaharness/sessions/cloud/restore";
import type { SandboxProvider, SnapshotRef, VolumeRef } from "../../../../metaharness/sandbox/providers";
import { fakeClient, fakeDb, type FakeDb } from "../../../routines/fake-client";

const WS = "ws-1";
const OWNER = "user-1";
const NOW = new Date("2026-12-08T10:00:00.000Z");
const SNAPSHOT: SnapshotRef = { provider: "fly", id: "vs-1", region: "iad", sizeGb: 10, createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-31T00:00:00.000Z" };
const RESTORED: VolumeRef = { provider: "fly", id: "vol-new", region: "iad" };

/** One expired session with a snapshot, and the restore claim the migration defines. */
function newDb(overrides: Record<string, unknown> = {}): FakeDb {
  const db = fakeDb({ sessions: [{ id: "s1", workspace_id: WS, owner_user_id: OWNER, status: "ended", sandbox_volume: null, sandbox_snapshot: SNAPSHOT, sandbox_op_id: null, ...overrides }], errors: [] });
  db.rpcs.claim_cloud_session_restore = (args) => {
    const s = db.tables.sessions!.find((r) => r.id === args.p_session_id)!;
    if (s.owner_user_id !== args.p_user_id) return { data: "not_owner" };
    if (s.sandbox_op_id) return { data: "busy" };
    if (s.sandbox_volume) return { data: "has_volume" };
    if (!s.sandbox_snapshot) return { data: "not_resumable" };
    s.sandbox_op_id = args.p_op_id;
    return { data: "ok" };
  };
  return db;
}

function provider(options: { createFails?: boolean } = {}) {
  const calls: string[] = [];
  const sandbox = {
    async createVolumeFromSnapshot(snapshot: SnapshotRef) {
      calls.push(`restore:${snapshot.id}`);
      if (options.createFails) throw new Error("Fly returned 500");
      return RESTORED;
    },
    async destroyVolume(volume: VolumeRef) { calls.push(`destroyVolume:${volume.id}`); },
  } as unknown as SandboxProvider;
  return { sandbox, calls };
}

const restore = (db: FakeDb, sandbox: SandboxProvider, userId = OWNER) =>
  restoreCloudSessionDisk({ client: fakeClient(db), provider: () => sandbox, now: () => NOW, newId: () => "op-1" }, { workspaceId: WS, sessionId: "s1", userId });
const row = (db: FakeDb) => db.tables.sessions![0]!;

describe("restoreCloudSessionDisk", () => {
  it("makes a new volume from the snapshot, saves it and releases the lock", async () => {
    const db = newDb();
    const { sandbox, calls } = provider();
    expect(await restore(db, sandbox)).toBe("restored");
    expect(calls).toEqual(["restore:vs-1"]);
    expect(row(db)).toMatchObject({ sandbox_volume: RESTORED, sandbox_snapshot: SNAPSHOT, sandbox_op_id: null });
    expect(row(db).last_event_at).toEqual(expect.any(String));
  });

  it("does nothing when the session still has its disk, or is someone else's", async () => {
    const { sandbox, calls } = provider();
    expect(await restore(newDb({ sandbox_volume: RESTORED }), sandbox)).toBe("has_volume");
    expect(await restore(newDb(), sandbox, "user-9")).toBe("not_owner");
    expect(calls).toEqual([]);
  });

  it("refuses a snapshot that has expired and releases the lock", async () => {
    const db = newDb({ sandbox_snapshot: { ...SNAPSHOT, expiresAt: "2026-12-07T00:00:00.000Z" } });
    const { sandbox, calls } = provider();
    expect(await restore(db, sandbox)).toBe("not_resumable");
    expect(calls).toEqual([]);
    expect(row(db).sandbox_op_id).toBeNull();
  });

  it("records a failed restore, keeps the session without a disk, and releases the lock", async () => {
    const db = newDb();
    const { sandbox } = provider({ createFails: true });
    expect(await restore(db, sandbox)).toBe("failed");
    expect(row(db)).toMatchObject({ sandbox_volume: null, sandbox_op_id: null });
    expect((db.tables.errors![0]!.detail_json as { code: string }).code).toBe("volume_restore_failed");
  });

  it("deletes the new volume when the lock was lost before it could be saved", async () => {
    const db = newDb();
    const { sandbox, calls } = provider();
    const original = sandbox.createVolumeFromSnapshot!;
    sandbox.createVolumeFromSnapshot = async (snapshot) => {
      const made = await original(snapshot);
      row(db).sandbox_op_id = "someone-else";
      return made;
    };
    expect(await restore(db, sandbox)).toBe("failed");
    expect(calls).toEqual(["restore:vs-1", "destroyVolume:vol-new"]);
    expect(row(db).sandbox_volume).toBeNull();
  });
});
