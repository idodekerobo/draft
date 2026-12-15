import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentRunSpec } from "draft-core/run-spec";
import { runCaller } from "draft-core/tools";
import { isCloudInteractiveRun, withCloudGithubAccess } from "../../../../metaharness/sessions/cloud/github-access";
import { createGithubTools } from "../../../../metaharness/tools/definitions/github";
import { invokeTool } from "../../../../metaharness/tools/invoke-tool";
import { ToolRegistry } from "../../../../metaharness/tools/tool-registry";
import { githubClient } from "../../../../connections/github/client-instance";
import * as access from "../../../../auth/workspace-access";
import { fakeClient, fakeDb } from "../../../routines/fake-client";

const WS = "11111111-1111-4111-8111-111111111111";
const cloud = {
  id: "22222222-2222-4222-8222-222222222222", workspaceId: WS, kind: "interactive", onBehalfOf: "33333333-3333-4333-8333-333333333333",
  execution: { target: { type: "sandbox" } }, permissions: [],
} as unknown as AgentRunSpec;
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { spies.splice(0).forEach((spy) => spy.mockRestore()); });

function setup() {
  const db = fakeDb({ connections: [{ workspace_id: WS, provider: "github", status: "active", connection_key: "123" }] });
  const registry = new ToolRegistry(createGithubTools(fakeClient(db)));
  const authorize = spyOn(access, "assertWorkspaceAccess").mockResolvedValue(null);
  const mint = spyOn(githubClient, "mintConnectedInstallationToken").mockResolvedValue({ token: "short-lived-secret", expiresAt: "2099-01-01T00:00:00Z" });
  spies.push(authorize, mint);
  const call = (run = withCloudGithubAccess(cloud)) => invokeTool({ registry, audit: async () => {} }, runCaller(run), "github.credential", {});
  return { db, registry, authorize, mint, call };
}

describe("cloud GitHub access", () => {
  it("upgrades active old cloud runs without a seed grant and keeps the credential hidden", async () => {
    const t = setup();
    expect(await t.call()).toMatchObject({ status: "ok", output: { token: "short-lived-secret" } });
    expect(cloud.permissions).toEqual([]);
    expect(t.mint).toHaveBeenCalledWith("123");
    expect(t.registry.listFor(withCloudGithubAccess(cloud))).toEqual([]);
    expect(t.registry.listForUser()).toEqual([]);
  });

  it("uses the current connection on every request and refuses a disconnection", async () => {
    const t = setup();
    await t.call();
    t.db.tables.connections![0]!.connection_key = "456";
    await t.call();
    expect(t.mint).toHaveBeenLastCalledWith("456");
    t.db.tables.connections![0]!.status = "revoked";
    expect(await t.call()).toMatchObject({ status: "refused", code: "github_not_connected" });
    expect(t.mint).toHaveBeenCalledTimes(2);
  });

  it("does not mint for a removed user and treats lookup failures as retryable errors", async () => {
    const t = setup();
    t.authorize.mockResolvedValue(new Response(null, { status: 403 }));
    expect(await t.call()).toMatchObject({ status: "refused", code: "not_allowed" });
    t.authorize.mockResolvedValue(new Response(null, { status: 500 }));
    expect(await t.call()).toMatchObject({ status: "error" });
    expect(t.mint).not.toHaveBeenCalled();
  });

  it("does not give the grant to local, ownerless, backend or routine runs", async () => {
    const t = setup();
    for (const run of [
      { ...cloud, kind: "routine" }, { ...cloud, onBehalfOf: null },
      { ...cloud, execution: { target: { type: "host" } } },
      { ...cloud, execution: { target: { type: "backend" } } },
    ] as AgentRunSpec[]) {
      expect(isCloudInteractiveRun(run)).toBe(false);
      expect(withCloudGithubAccess(run)).toBe(run);
      expect(await t.call(run)).toMatchObject({ status: "denied", code: "not_permitted" });
      const forged = { ...run, permissions: withCloudGithubAccess(cloud).permissions };
      expect(await t.call(forged)).toMatchObject({ status: "refused", code: "invalid_permission" });
    }
    expect(t.mint).not.toHaveBeenCalled();
  });
});
