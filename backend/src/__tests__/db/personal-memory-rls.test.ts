import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { setupDbIntegrationTest } from "./support";

const { describeWithDatabase, db, createWorkspace } = setupDbIntegrationTest("personal memory privacy", "personal-memory");
const users: string[] = [];
describeWithDatabase("personal memory RLS", () => {
  afterEach(async () => { if (users.length) await db()`delete from auth.users where id = any(${db().array(users.splice(0), "uuid")})`; });
  test("only the owner while a workspace member can read; authenticated users cannot write", async () => {
    const { workspaceId } = await createWorkspace();
    const [workspace] = await db()<[{ organization_id: string; team_id: string }]>`select organization_id, team_id from workspaces where id = ${workspaceId}`;
    const addUser = async () => {
      const id = randomUUID(); users.push(id);
      await db()`insert into auth.users (id, email) values (${id}, ${`${id}@example.test`})`;
      await db()`update users set organization_id = ${workspace.organization_id}, primary_team_id = ${workspace.team_id}, status = 'active' where id = ${id}`;
      return id;
    };
    const owner = await addUser(); const teammate = await addUser();
    await db()`insert into personal_memory_documents (workspace_id, user_id, path, content, description, content_hash, last_edited_by) values (${workspaceId}, ${owner}, 'preferences.md', 'private', 'Preferences', 'hash', 'person')`;
    const asUser = async (id: string) => db().begin(async tx => {
      await tx`set local role authenticated`;
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: id, role: "authenticated" })}, true)`;
      return tx`select path from personal_memory_documents where workspace_id = ${workspaceId}`;
    });
    expect(await asUser(owner)).toHaveLength(1);
    expect(await asUser(teammate)).toHaveLength(0);
    await expect(db().begin(async tx => {
      await tx`set local role authenticated`;
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: owner, role: "authenticated" })}, true)`;
      await tx`insert into personal_memory_documents (workspace_id, user_id, path, content, description, content_hash, last_edited_by) values (${workspaceId}, ${owner}, 'other.md', 'private', 'Other', 'hash', 'person')`;
    })).rejects.toThrow();
    await db()`insert into personal_memory_documents (workspace_id, user_id, path, content, description, content_hash, last_edited_by)
      select ${workspaceId}, ${owner}, 'doc-' || n || '.md', 'text', 'description', 'hash', 'person' from generate_series(1, 148) n`;
    const create = (path: string) => db()`insert into personal_memory_documents (workspace_id, user_id, path, content, description, content_hash, last_edited_by) values (${workspaceId}, ${owner}, ${path}, 'text', 'description', 'hash', 'person')`;
    const results = await Promise.allSettled([create("parallel-a.md"), create("parallel-b.md")]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    await db()`update users set organization_id = null, primary_team_id = null where id = ${owner}`;
    expect(await asUser(owner)).toHaveLength(0);
  }, 30_000);
});
