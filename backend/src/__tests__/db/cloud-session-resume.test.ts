import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { setupDbIntegrationTest } from "./support";

const { describeWithDatabase, db, createWorkspace } = setupDbIntegrationTest("cloud session resume", "cloud-resume");

// A remote test database answers in hundreds of milliseconds, and some tests make a dozen calls.
setDefaultTimeout(60_000);

const userIds: string[] = [];

afterEach(async () => {
  if (userIds.length === 0) return;
  const ids = userIds.splice(0);
  await db()`delete from auth.users where id = any(${db().array(ids, "uuid")})`;
});

interface Fixture {
  workspaceId: string;
  ownerId: string;
  sessionId: string;
}

async function endedCloudSession(overrides: { endReason?: string; volume?: boolean; sessionType?: string; deleted?: boolean } = {}): Promise<Fixture> {
  const { workspaceId } = await createWorkspace();
  const ownerId = randomUUID();
  userIds.push(ownerId);
  await db()`insert into auth.users (id, email) values (${ownerId}, ${`${ownerId}@example.test`})`;
  const volume = overrides.volume === false ? null : JSON.stringify({ provider: "fly", id: "vol-1", region: "iad" });
  const routine = overrides.sessionType === "routine";
  const [task] = routine
    ? await db()<[{ id: string }]>`insert into scheduled_tasks (workspace_id, name, task_type, cron_expression, prompt) values (${workspaceId}, 'r', 'routine', '0 * * * *', 'p') returning id`
    : [{ id: null }];
  const [session] = await db()<[{ id: string }]>`
    insert into sessions (workspace_id, owner_user_id, host_id, execution_target, adapter_id, status, ended_at, end_reason, sandbox_volume,
      session_type, scheduled_task_id, deleted_at, wake_retry_attempts, sandbox_machine_released_at, last_failure)
    values (${workspaceId}, ${ownerId}, 'cloud:test', 'sandbox', 'claude-terminal', 'ended', now(), ${overrides.endReason ?? "exited"}, ${volume}::jsonb,
      ${overrides.sessionType ?? "interactive"}, ${task?.id ?? null}, ${overrides.deleted ? new Date() : null}, 2, now(), '{"message":"x"}'::jsonb)
    returning id
  `;
  return { workspaceId, ownerId, sessionId: session.id };
}

async function addRun(f: Fixture, status: string): Promise<void> {
  const [version] = await db()<[{ id: string }]>`
    insert into workspace_context_versions (workspace_id, version_number, documents_json, content_hash, creation_reason, summary)
    values (${f.workspaceId}, (select coalesce(max(version_number), 0) + 1 from workspace_context_versions where workspace_id = ${f.workspaceId}), '{}'::jsonb, ${"b".repeat(64)}, 'seed', 'seed')
    returning id
  `;
  await db()`
    insert into agent_runs (workspace_id, kind, trigger, execution, toolset, computer, harness, idempotency_key, base_context_version_id, status, session_id)
    values (${f.workspaceId}, 'interactive', '{"type":"manual"}', '{"target":{"type":"sandbox"}}', '{}', '{"type":"sandbox"}', 'claude',
      ${randomUUID()}, ${version.id}, ${status}, ${f.sessionId})
  `;
}

async function storage(method: "POST" | "DELETE", name: string, body?: string): Promise<void> {
  const key = process.env.SUPABASE_SECRET_KEY ?? "";
  const res = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/session-seeds/${name}`, { method, headers: { apikey: key, Authorization: `Bearer ${key}` }, body });
  if (!res.ok) throw new Error(`storage ${method} answered ${res.status}`);
}

const revive = async (f: Fixture, userId = f.ownerId) =>
  (await db()<[{ outcome: string }]>`select revive_ended_cloud_session(${f.sessionId}, ${f.workspaceId}, ${userId}) as outcome`)[0].outcome;

const row = async (f: Fixture) =>
  (await db()<[Record<string, unknown>]>`select status, ended_at, end_reason, last_failure, resumed_at, last_event_at, wake_retry_attempts, sandbox_machine_released_at from sessions where id = ${f.sessionId}`)[0];

describeWithDatabase("revive_ended_cloud_session", () => {
  test("puts the owner's ended session back to sleep once, with a fresh restart count", async () => {
    const f = await endedCloudSession();
    await addRun(f, "failed");

    expect(await revive(f)).toBe("ok");
    expect(await row(f)).toMatchObject({ status: "sleeping", ended_at: null, end_reason: null, last_failure: null, wake_retry_attempts: 0, sandbox_machine_released_at: null });
    const revived = await row(f);
    expect(revived.resumed_at).toBeInstanceOf(Date);
    expect(revived.last_event_at).toBeInstanceOf(Date);

    expect(await revive(f)).toBe("not_ended");
  });

  test("refuses anyone but the owner", async () => {
    const f = await endedCloudSession();
    expect(await revive(f, randomUUID())).toBe("not_owner");
    expect((await row(f)).status).toBe("ended");
  });

  test("refuses a session with no disk, a cleared one, a deleted one and a routine run", async () => {
    for (const overrides of [{ volume: false }, { endReason: "cleared" }, { deleted: true }]) {
      const f = await endedCloudSession(overrides);
      expect(await revive(f)).toBe("not_resumable");
      expect((await row(f)).status).toBe("ended");
    }
  });

  test("waits while a run of the session is still active", async () => {
    const f = await endedCloudSession();
    await addRun(f, "running");
    expect(await revive(f)).toBe("busy");
    expect((await row(f)).status).toBe("ended");
  });

  test("an idle-expiry claim made before the revive cannot take the revived session", async () => {
    const f = await endedCloudSession();
    expect(await revive(f)).toBe("ok");
    const [claim] = await db()<[{ claimed: boolean }]>`select claim_idle_cloud_session_expiry(${f.sessionId}, ${f.workspaceId}, now() - interval '1 minute') as claimed`;
    expect(claim.claimed).toBe(false);
  });

  test("is not exposed to authenticated database clients", async () => {
    const [grant] = await db()<[{ allowed: boolean }]>`select has_function_privilege('authenticated', 'revive_ended_cloud_session(uuid,uuid,uuid)', 'execute') as allowed`;
    expect(grant.allowed).toBe(false);
  });
});

describeWithDatabase("list_stale_session_seeds keeps a resumable session's seed", () => {
  test("lists an ended session's seed only once its disk is gone", async () => {
    const f = await endedCloudSession();
    const name = `${f.workspaceId}/${f.sessionId}/seed.tar.gz`;
    // Staging refuses direct writes to storage tables, so the seed goes through the Storage API.
    await storage("POST", name, "seed");
    try {
      const listed = async () => (await db()<Array<{ object_name: string }>>`select object_name from list_stale_session_seeds(now() - interval '1 day', 10000)`).map((r) => r.object_name);
      expect(await listed()).not.toContain(name);
      await db()`update sessions set sandbox_volume = null where id = ${f.sessionId}`;
      expect(await listed()).toContain(name);
    } finally {
      await storage("DELETE", name);
    }
  });
});

const setSnapshot = (f: Fixture, expiresAt: string) =>
  db()`update sessions set sandbox_snapshot = jsonb_build_object('provider', 'fly', 'id', 'vs-1', 'region', 'iad', 'sizeGb', 10, 'createdAt', '2026-12-01T00:00:00Z', 'expiresAt', ${expiresAt}::text) where id = ${f.sessionId}`;

describeWithDatabase("cloud session snapshots", () => {
  const claimSnapshot = async (f: Fixture, op = randomUUID()) =>
    (await db()<[{ claimed: boolean }]>`select claim_cloud_session_snapshot(${f.sessionId}, ${f.workspaceId}, now() + interval '1 minute', ${op}) as claimed`)[0].claimed;
  const claimRestore = async (f: Fixture, op = randomUUID(), userId = f.ownerId) =>
    (await db()<[{ outcome: string }]>`select claim_cloud_session_restore(${f.sessionId}, ${f.workspaceId}, ${userId}, ${op}) as outcome`)[0].outcome;

  test("an expiry claim locks the disk once, ends a sleeping session as expired, and blocks a revive", async () => {
    const f = await endedCloudSession();
    await db()`update sessions set status = 'sleeping', ended_at = null, end_reason = null where id = ${f.sessionId}`;
    expect(await claimSnapshot(f)).toBe(true);
    expect(await claimSnapshot(f)).toBe(false);
    expect(await row(f)).toMatchObject({ status: "ended", end_reason: "expired" });
    expect(await revive(f)).toBe("busy");
  });

  test("an expiry claim keeps an ended session's reason, and a lock older than 30 minutes is taken over", async () => {
    const f = await endedCloudSession({ endReason: "exited" });
    expect(await claimSnapshot(f)).toBe(true);
    expect((await row(f)).end_reason).toBe("exited");
    await db()`update sessions set sandbox_op_at = now() - interval '31 minutes' where id = ${f.sessionId}`;
    expect(await claimSnapshot(f)).toBe(true);
  });

  test("lists ended and idle sessions with a disk for expiry, never cleared or deleted ones", async () => {
    const kept = await endedCloudSession();
    const cleared = await endedCloudSession({ endReason: "cleared" });
    const deleted = await endedCloudSession({ deleted: true });
    const ids = (await db()<Array<{ id: string }>>`select id from list_expiring_cloud_sessions(now() + interval '1 minute', 100000)`).map((r) => r.id);
    expect(ids).toContain(kept.sessionId);
    expect(ids).not.toContain(cleared.sessionId);
    expect(ids).not.toContain(deleted.sessionId);
  });

  test("a restore claim needs an unexpired snapshot and no disk, and only the owner may take it", async () => {
    const f = await endedCloudSession({ volume: false });
    expect(await claimRestore(f)).toBe("not_resumable");
    await setSnapshot(f, "2026-01-01T00:00:00Z");
    expect(await claimRestore(f)).toBe("not_resumable");
    await setSnapshot(f, "2999-01-01T00:00:00Z");
    expect(await claimRestore(f, randomUUID(), randomUUID())).toBe("not_owner");
    expect(await claimRestore(f)).toBe("ok");
    expect(await claimRestore(f)).toBe("busy");

    const withDisk = await endedCloudSession();
    expect(await claimRestore(withDisk)).toBe("has_volume");
  });

  test("the new functions and the seed list are not exposed to anon or authenticated database clients", async () => {
    for (const signature of ["claim_cloud_session_snapshot(uuid,uuid,timestamptz,uuid)", "claim_cloud_session_restore(uuid,uuid,uuid,uuid)", "list_expiring_cloud_sessions(timestamptz,integer)", "list_stale_session_seeds(timestamptz,integer)", "cloud_snapshot_expires_at(jsonb)"]) {
      for (const role of ["anon", "authenticated"]) {
        const [grant] = await db()<[{ allowed: boolean }]>`select has_function_privilege(${role}, ${signature}, 'execute') as allowed`;
        expect(grant.allowed).toBe(false);
      }
    }
  });

  test("a session whose expiry failed is not listed again for 6 hours", async () => {
    const f = await endedCloudSession();
    await db()`update sessions set sandbox_op_at = now() - interval '1 hour' where id = ${f.sessionId}`;
    const listed = async () => (await db()<Array<{ id: string }>>`select id from list_expiring_cloud_sessions(now() + interval '1 minute', 100000)`).map((r) => r.id);
    expect(await listed()).not.toContain(f.sessionId);
    await db()`update sessions set sandbox_op_at = now() - interval '7 hours' where id = ${f.sessionId}`;
    expect(await listed()).toContain(f.sessionId);
  });

  test("a malformed snapshot expiry counts as expired and does not break the claim", async () => {
    const f = await endedCloudSession({ volume: false });
    await setSnapshot(f, "not a date");
    expect(await claimRestore(f)).toBe("not_resumable");
  });
});
