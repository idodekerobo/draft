import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { setupDbIntegrationTest } from "./support";

const { describeWithDatabase, db, createWorkspace } = setupDbIntegrationTest("cloud session recovery", "cloud-recovery");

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

async function cloudSession(overrides: { status?: string; volume?: boolean } = {}): Promise<Fixture> {
  const { workspaceId } = await createWorkspace();
  const ownerId = randomUUID();
  userIds.push(ownerId);
  await db()`insert into auth.users (id, email) values (${ownerId}, ${`${ownerId}@example.test`})`;
  const volume = overrides.volume === false ? null : JSON.stringify({ provider: "fly", id: "vol-1", region: "iad" });
  const [session] = await db()<[{ id: string }]>`
    insert into sessions (workspace_id, owner_user_id, host_id, execution_target, adapter_id, status, sandbox_volume)
    values (${workspaceId}, ${ownerId}, 'cloud:test', 'sandbox', 'claude-terminal', ${overrides.status ?? "starting"}, ${volume}::jsonb)
    returning id
  `;
  return { workspaceId, ownerId, sessionId: session.id };
}

async function addRun(f: Fixture, fields: { status: string; slept?: boolean; ageSeconds?: number }): Promise<string> {
  const [version] = await db()<[{ id: string }]>`
    insert into workspace_context_versions (workspace_id, version_number, documents_json, content_hash, creation_reason, summary)
    values (${f.workspaceId}, (select coalesce(max(version_number), 0) + 1 from workspace_context_versions where workspace_id = ${f.workspaceId}), '{}'::jsonb, ${"b".repeat(64)}, 'seed', 'seed')
    returning id
  `;
  const [row] = await db()<[{ id: string }]>`
    insert into agent_runs (workspace_id, kind, trigger, execution, toolset, computer, harness, idempotency_key, base_context_version_id, status, session_id, sleep_committed_at, created_at)
    values (${f.workspaceId}, 'interactive', '{"type":"manual"}', '{"target":{"type":"sandbox"}}', '{}', '{"type":"sandbox"}', 'claude',
      ${randomUUID()}, ${version.id}, ${fields.status}, ${f.sessionId}, ${fields.slept ? new Date() : null}, now() - make_interval(secs => ${fields.ageSeconds ?? 0}))
    returning id
  `;
  return row.id;
}

async function addInput(f: Fixture, state = "queued"): Promise<string> {
  const [row] = await db()<[{ id: string }]>`
    insert into session_inputs (session_id, workspace_id, author_user_id, author_name, kind, payload, state)
    values (${f.sessionId}, ${f.workspaceId}, ${f.ownerId}, 'Owner', 'message', '{"text":"hi"}', ${state})
    returning id
  `;
  return row.id;
}

const ageAttempt = (f: Fixture, seconds: number) => db()`update sessions set attempt_started_at = now() - make_interval(secs => ${seconds}) where id = ${f.sessionId}`;

async function sessionRow(f: Fixture) {
  // As text: a Date drops microseconds, and the recovery compares the attempt exactly, as the backend's ISO string does.
  const [row] = await db()<[{ status: string; end_reason: string | null; waking: boolean; attempt_started_at: string; wake_run_id: string | null }]>`
    select status, end_reason, waking, attempt_started_at::text as attempt_started_at, wake_run_id from sessions where id = ${f.sessionId}
  `;
  return row;
}

/** Settles the attempt the caller read: the session as it is now, unless `read` is an earlier copy. */
async function recover(f: Fixture, read?: { attempt_started_at: string; wake_run_id: string | null }): Promise<string> {
  const { attempt_started_at, wake_run_id } = read ?? (await sessionRow(f));
  const [row] = await db()<[{ outcome: string }]>`
    select recover_stuck_cloud_start(${f.sessionId}, ${f.workspaceId}, ${attempt_started_at}::timestamptz, ${wake_run_id}::uuid, interval '3 minutes', interval '10 minutes', 'test') as outcome
  `;
  return row.outcome;
}

const inputState = async (id: string) => (await db()<[{ state: string; reason: string | null }]>`select state, reason from session_inputs where id = ${id}`)[0];
const runStatus = async (id: string) => (await db()<[{ status: string; failure_code: string | null }]>`select status, failure_code from agent_runs where id = ${id}`)[0];
const claimWake = async (f: Fixture, runId = randomUUID()) =>
  (await db()<[{ claimed: boolean }]>`select claim_cloud_session_wake(${f.sessionId}, ${f.workspaceId}, ${runId}) as claimed`)[0].claimed;

describeWithDatabase("recover_stuck_cloud_start", () => {
  test("ends a first start older than three minutes, fails its run and its waiting message", async () => {
    const f = await cloudSession();
    const runId = await addRun(f, { status: "preparing" });
    const inputId = await addInput(f);
    await ageAttempt(f, 200);

    expect(await recover(f)).toBe("ended");
    expect(await sessionRow(f)).toMatchObject({ status: "ended", end_reason: "start_failed" });
    expect(await runStatus(runId)).toEqual({ status: "failed", failure_code: "host_lost" });
    expect(await inputState(inputId)).toEqual({ state: "failed", reason: "session_ended" });
  });

  test("skips a first start younger than three minutes", async () => {
    const f = await cloudSession();
    await ageAttempt(f, 60);
    expect(await recover(f)).toBe("skipped");
    expect((await sessionRow(f)).status).toBe("starting");
  });

  test("sleeps a session that has slept before, after ten minutes, and keeps its message queued", async () => {
    const f = await cloudSession({ status: "host_offline" });
    await addRun(f, { status: "succeeded", slept: true, ageSeconds: 3_600 });
    const runId = await addRun(f, { status: "running" });
    const inputId = await addInput(f);
    await ageAttempt(f, 300);
    expect(await recover(f)).toBe("skipped");

    await ageAttempt(f, 700);
    expect(await recover(f)).toBe("slept");
    expect(await sessionRow(f)).toMatchObject({ status: "sleeping", end_reason: null, waking: false });
    expect((await runStatus(runId)).status).toBe("failed");
    expect(await inputState(inputId)).toEqual({ state: "queued", reason: null });
  });

  test("ends a session that has slept before but has no volume to wake on", async () => {
    const f = await cloudSession({ status: "host_offline", volume: false });
    await addRun(f, { status: "succeeded", slept: true, ageSeconds: 3_600 });
    await ageAttempt(f, 700);
    expect(await recover(f)).toBe("ended");
  });

  test("a woken session is timed from its wake, not from its first start", async () => {
    const f = await cloudSession({ status: "sleeping" });
    await addRun(f, { status: "succeeded", slept: true, ageSeconds: 3_600 });
    await db()`update sessions set started_at = now() - interval '1 hour', attempt_started_at = now() - interval '1 hour' where id = ${f.sessionId}`;

    expect(await claimWake(f)).toBe(true);
    const row = await sessionRow(f);
    expect(row.waking).toBe(true);
    expect(Date.parse(row.attempt_started_at)).toBeGreaterThan(Date.now() - 60_000);
    expect(await recover(f)).toBe("skipped");
    expect((await sessionRow(f)).status).toBe("starting");
  });

  test("the light read carries the wake attempt time, so a viewer's clock counts from the wake", async () => {
    const f = await cloudSession({ status: "sleeping" });
    await addRun(f, { status: "succeeded", slept: true, ageSeconds: 3_600 });
    await db()`update sessions set started_at = now() - interval '1 hour', attempt_started_at = now() - interval '1 hour' where id = ${f.sessionId}`;

    expect(await claimWake(f)).toBe(true);
    const [{ light }] = await db()<[{ light: { session: { attempt_started_at: string; waking: boolean } } }]>`
      select read_session_light(p_workspace_id => ${f.workspaceId}, p_session_id => ${f.sessionId}, p_viewer_user_id => ${f.ownerId})->'light' as light
    `;
    expect(light.session.waking).toBe(true);
    expect(Date.parse(light.session.attempt_started_at)).toBe(Date.parse((await sessionRow(f)).attempt_started_at));
    expect(Date.parse(light.session.attempt_started_at)).toBeGreaterThan(Date.now() - 60_000);
  });

  test("skips when a newer attempt began after the caller read the session", async () => {
    const f = await cloudSession({ status: "host_offline" });
    await addRun(f, { status: "succeeded", slept: true, ageSeconds: 3_600 });
    await ageAttempt(f, 700);
    const read = await sessionRow(f);
    await db()`update sessions set status = 'sleeping' where id = ${f.sessionId}`;
    await claimWake(f);
    await ageAttempt(f, 700);

    expect(await recover(f, read)).toBe("skipped");
    expect((await sessionRow(f)).status).toBe("starting");
  });

  test("two recoverers at once settle the attempt once", async () => {
    const f = await cloudSession();
    await ageAttempt(f, 200);
    const outcomes = await Promise.all([recover(f), recover(f), recover(f)]);
    expect(outcomes.filter((outcome) => outcome === "ended")).toHaveLength(1);
  });

  test("is not callable by database clients", async () => {
    const [row] = await db()<[{ allowed: boolean }]>`
      select has_function_privilege('authenticated', 'recover_stuck_cloud_start(uuid,uuid,timestamptz,uuid,interval,interval,text)', 'execute') as allowed
    `;
    expect(row.allowed).toBe(false);
  });
});

describeWithDatabase("waking is true only while a wake starts", () => {
  test("every status change away from starting clears it", async () => {
    for (const status of ["live", "host_offline", "sleeping", "ended"]) {
      const f = await cloudSession({ status: "sleeping" });
      await claimWake(f);
      await db()`update sessions set status = ${status} where id = ${f.sessionId}`;
      expect((await sessionRow(f)).waking).toBe(false);
    }
  });

  test("a heartbeat that revives an offline host clears it", async () => {
    const f = await cloudSession({ status: "sleeping" });
    await claimWake(f);
    await db()`update sessions set status = 'host_offline' where id = ${f.sessionId}`;
    await db()`update sessions set waking = true where id = ${f.sessionId}`;
    expect((await sessionRow(f)).waking).toBe(false);
    await db()`select heartbeat_session(${f.sessionId}, ${f.workspaceId}, 'cloud:test', null)`;
    expect(await sessionRow(f)).toMatchObject({ status: "live", waking: false });
  });

  test("a session woken once is picked again by the undelivered-message retry", async () => {
    const f = await cloudSession({ status: "sleeping" });
    await claimWake(f);
    await db()`update sessions set status = 'sleeping' where id = ${f.sessionId}`;
    await addInput(f);
    const rows = await db()<Array<{ session_id: string }>>`select * from claim_sleeping_sessions_with_inputs(500, interval '2 minutes', 12)`;
    expect(rows.map((row) => row.session_id)).toContain(f.sessionId);
  });
});

describeWithDatabase("claim_idle_cloud_session_expiry", () => {
  const claim = async (f: Fixture) =>
    (await db()<[{ claimed: boolean }]>`select claim_idle_cloud_session_expiry(${f.sessionId}, ${f.workspaceId}, now()) as claimed`)[0].claimed;
  const idle = (f: Fixture) => db()`update sessions set last_event_at = now() - interval '30 days' where id = ${f.sessionId}`;

  test("ends an idle sleeping session", async () => {
    const f = await cloudSession({ status: "sleeping" });
    await idle(f);
    expect(await claim(f)).toBe(true);
    expect(await sessionRow(f)).toMatchObject({ status: "ended", end_reason: "expired" });
  });

  test("refuses while a message waits for the session", async () => {
    const f = await cloudSession({ status: "sleeping" });
    await idle(f);
    await addInput(f);
    expect(await claim(f)).toBe(false);
    expect((await sessionRow(f)).status).toBe("sleeping");
  });

  test("refuses a session that had an event after the cutoff", async () => {
    const f = await cloudSession({ status: "sleeping" });
    await db()`update sessions set last_event_at = now() + interval '1 minute' where id = ${f.sessionId}`;
    expect(await claim(f)).toBe(false);
  });
});
