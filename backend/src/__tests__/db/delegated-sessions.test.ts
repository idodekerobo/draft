import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { setupDbIntegrationTest } from "./support";

const { describeWithDatabase, db, createWorkspace } = setupDbIntegrationTest("delegated sessions", "delegated");

setDefaultTimeout(60_000);

const userIds: string[] = [];

afterEach(async () => {
  if (userIds.length === 0) return;
  const ids = userIds.splice(0);
  await db()`delete from auth.users where id = any(${db().array(ids, "uuid")})`;
});

async function lead(): Promise<{ workspaceId: string; ownerId: string; leadId: string }> {
  const { workspaceId } = await createWorkspace();
  const ownerId = randomUUID();
  userIds.push(ownerId);
  await db()`insert into auth.users (id, email) values (${ownerId}, ${`${ownerId}@example.test`})`;
  const [row] = await db()<[{ id: string }]>`
    insert into sessions (workspace_id, owner_user_id, host_id, execution_target, adapter_id, status)
    values (${workspaceId}, ${ownerId}, 'cloud:lead', 'sandbox', 'claude-terminal', 'live')
    returning id
  `;
  return { workspaceId, ownerId, leadId: row.id };
}

async function admit(f: { workspaceId: string; ownerId: string; leadId: string }, input: { requestId: string; team?: string | null; source?: unknown; summary?: string; cloudEnvironmentId?: string }) {
  const id = randomUUID();
  const session = {
    id, harness: "claude", model: null, reasoning_effort: null, host_id: `cloud:${id}`, git_remote: null, folder_name: null,
    title: "t", seed: { kind: "empty" }, execution_target: "sandbox", adapter_id: "claude-terminal", task_summary: input.summary ?? "Do it",
    ...(input.cloudEnvironmentId ? { cloud_environment_id: input.cloudEnvironmentId } : {}),
  };
  const [row] = await db()<[{ result: { session_id: string; input_id: string; existing: boolean; team: string | null } }]>`
    select admit_delegated_session(
      p_workspace_id => ${f.workspaceId}, p_owner_user_id => ${f.ownerId}, p_caller_session_id => ${f.leadId},
      p_requesting_run_id => null, p_request_id => ${input.requestId}, p_task => 'Do it', p_session => ${JSON.stringify(session)}::text::jsonb,
      p_watch => false, p_name => null, p_team_name => ${input.team ?? null},
      p_source => ${input.source === undefined ? null : JSON.stringify(input.source)}::text::jsonb
    ) as result
  `;
  return row.result;
}

const payloadOf = async (inputId: string) => (await db()<[{ payload: Record<string, unknown> }]>`select payload from session_inputs where id = ${inputId}`)[0].payload;

describeWithDatabase("admit_delegated_session teams and sources", () => {
  test("stores the team and tags the task with its source", async () => {
    const f = await lead();
    const admitted = await admit(f, { requestId: "r1", team: "memo", source: { type: "delegated_task", fromSessionId: f.leadId } });
    expect(admitted.team).toBe("memo");
    const [session] = await db()<[{ team_name: string | null }]>`select team_name from sessions where id = ${admitted.session_id}`;
    expect(session.team_name).toBe("memo");
    expect(await payloadOf(admitted.input_id)).toEqual({ text: "Do it", source: { type: "delegated_task", fromSessionId: f.leadId } });
  });

  test("leaves a solo session without a team and its task without a source key", async () => {
    const f = await lead();
    const admitted = await admit(f, { requestId: "r1" });
    expect(admitted.team).toBeNull();
    expect(await payloadOf(admitted.input_id)).toEqual({ text: "Do it" });
  });

  test("returns the same session for a retry, and refuses a retry that asks for a different one", async () => {
    const f = await lead();
    const first = await admit(f, { requestId: "r1", team: "memo" });
    const again = await admit(f, { requestId: "r1", team: "memo" });
    expect(again).toMatchObject({ session_id: first.session_id, existing: true });
    await expect(admit(f, { requestId: "r1", team: "other" })).rejects.toThrow(/request_conflict/);
    await expect(admit(f, { requestId: "r1", team: "memo", summary: "Something else" })).rejects.toThrow(/request_conflict/);
  });
});

async function failure(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String(error);
  }
  return "no error";
}

async function cloudEnvironment(workspaceId: string, name = "prod-ro"): Promise<string> {
  const [row] = await db()<[{ id: string }]>`insert into workspace_cloud_environments (workspace_id, name) values (${workspaceId}, ${name}) returning id`;
  return row.id;
}

describeWithDatabase("workspace cloud environments", () => {
  test("keeps names unique among live environments only, and checks names", async () => {
    const f = await lead();
    const first = await cloudEnvironment(f.workspaceId);
    expect(await failure(() => cloudEnvironment(f.workspaceId))).toMatch(/duplicate key/);
    await db()`update workspace_cloud_environments set deleted_at = now() where id = ${first}`;
    expect(await cloudEnvironment(f.workspaceId)).toBeString();
    expect(await failure(() => cloudEnvironment(f.workspaceId, "Bad Name"))).toMatch(/check constraint/);
    expect(await failure(async () => db()`insert into workspace_cloud_environment_variables (workspace_id, cloud_environment_id, name, encrypted_value, encryption_key_version) values (${f.workspaceId}, ${first}, '1BAD', decode('00', 'hex'), 'v2')`)).toMatch(/check constraint/);
  });

  test("a delegated session pins its environment, and a retry naming another one is a conflict", async () => {
    const f = await lead();
    const env = await cloudEnvironment(f.workspaceId);
    const other = await cloudEnvironment(f.workspaceId, "other");
    const admitted = await admit(f, { requestId: "r1", cloudEnvironmentId: env });
    const [session] = await db()<[{ cloud_environment_id: string | null }]>`select cloud_environment_id from sessions where id = ${admitted.session_id}`;
    expect(session.cloud_environment_id).toBe(env);
    expect(await admit(f, { requestId: "r1", cloudEnvironmentId: env })).toMatchObject({ session_id: admitted.session_id, existing: true });
    await expect(admit(f, { requestId: "r1", cloudEnvironmentId: other })).rejects.toThrow(/request_conflict/);
  });

  test("a person's cloud session pins its environment", async () => {
    const f = await lead();
    const env = await cloudEnvironment(f.workspaceId);
    const id = randomUUID();
    const fields = { id, workspace_id: f.workspaceId, owner_user_id: f.ownerId, host_id: `cloud:${id}`, harness: "claude", execution_target: "sandbox", adapter_id: "claude-terminal", seed: { kind: "empty" }, cloud_environment_id: env };
    await db()`select create_interactive_session(${JSON.stringify(fields)}::text::jsonb, null, ${"f".repeat(64)})`;
    const [session] = await db()<[{ cloud_environment_id: string | null }]>`select cloud_environment_id from sessions where id = ${id}`;
    expect(session.cloud_environment_id).toBe(env);
  });
});
