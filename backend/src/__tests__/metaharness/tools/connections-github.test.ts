import { describe, expect, it } from "bun:test";
import { parseUserId, parseWorkspaceId } from "draft-core/run-spec";
import { personCaller } from "draft-core/tools";
import { createIntegrationTools, type IntegrationToolDeps } from "../../../metaharness/tools/definitions/integrations";
import { invokeTool } from "../../../metaharness/tools/invoke-tool";
import { ToolRegistry } from "../../../metaharness/tools/tool-registry";
import { fakeClient, fakeDb } from "../../routines/fake-client";

const WS = "11111111-1111-4111-8111-111111111111";
const OWNER = "44444444-4444-4444-8444-444444444444";

async function listGithub(listRepos: NonNullable<NonNullable<IntegrationToolDeps["github"]>["listRepos"]>, connected = true, args: { provider?: "github" } = { provider: "github" }) {
  const db = fakeDb({ connections: connected ? [{ workspace_id: WS, provider: "github", status: "active", connected_by_user_id: OWNER, connection_key: "1" }] : [] });
  const registry = new ToolRegistry(createIntegrationTools(fakeClient(db), { github: { listRepos } }));
  const result = await invokeTool(
    { registry, audit: async () => {}, authorizeUser: async () => null },
    personCaller({ userId: parseUserId(OWNER), workspaceId: parseWorkspaceId(WS), via: "app" }),
    "connections.list",
    args,
  );
  return (result as { output: { connections: Array<Record<string, unknown>> } }).output.connections[0]!;
}

describe("connections.list for GitHub", () => {
  it("lists the connected repositories", async () => {
    const row = await listGithub(async () => ["acme/api", "acme/web"]);
    expect(row.repositories).toEqual(["acme/api", "acme/web"]);
    expect(row.actions).toEqual([]);
  });

  it("leaves the repositories out unless GitHub was asked for", async () => {
    const row = await listGithub(async () => { throw new Error("should not be called"); }, true, {});
    expect(row.repositories).toBeUndefined();
    expect(row.repositoriesError).toBeUndefined();
  });

  it("does not ask GitHub when it is not connected", async () => {
    const row = await listGithub(async () => { throw new Error("should not be called"); }, false);
    expect(row.repositories).toBeUndefined();
    expect(row.repositoriesError).toBeUndefined();
  });

  it("keeps the list working when GitHub fails", async () => {
    const row = await listGithub(async () => { throw new Error("boom"); });
    expect(row.status).toBe("connected");
    expect(row.repositoriesError).toContain("GitHub did not return");
  });
});
