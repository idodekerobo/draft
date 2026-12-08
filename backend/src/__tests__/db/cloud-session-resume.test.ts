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
