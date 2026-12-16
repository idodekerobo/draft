import { describe, expect, it } from "bun:test";
import { parseAgentRunId, parseHostId, parseUserId, parseWorkspaceId, type AgentRunSpec } from "draft-core/run-spec";
import { ownerRunCaller, personCaller, runCaller, type ToolCaller } from "draft-core/tools";
import { createContextTools } from "../../../metaharness/tools/definitions/context";
import { createFakePersonalDb } from "../context/fake-personal-memory-db";
const workspaceId = parseWorkspaceId("11111111-1111-4111-8111-111111111111");
const userId = parseUserId("33333333-3333-4333-8333-333333333333");
describe("personal context tools", () => {
  it("supports private writes, reads and direct deletion; MCP cannot delete", async () => {
    const db = createFakePersonalDb(); const tools = createContextTools(db.client);
    const cli = personCaller({ workspaceId, userId, via: "cli" }); const mcp = personCaller({ workspaceId, userId, via: "mcp" });
    const call = (name: string, caller: typeof cli, input: unknown) => tools.find(t => t.name === name)!.run(caller, input);
    const change = { scope: "personal", summary: "private summary", changes: [{ path: "a.md", content: "private content", baseSha: null }] };
    expect(await call("context.write", cli, change)).toMatchObject({ status: "ok", output: { written: ["a.md"] } });
    expect(await call("context.read", cli, { scope: "personal", paths: ["a.md"] })).toMatchObject({ status: "ok", output: { documents: [{ content: "private content" }] } });
    const deletion = { scope: "personal", summary: "remove", changes: [{ path: "a.md", delete: true }] };
    expect(await call("context.write", mcp, deletion)).toMatchObject({ status: "refused", code: "delete_not_allowed" });
    expect(await call("context.write", cli, deletion)).toMatchObject({ status: "ok", output: { deleted: ["a.md"] } });
  });
  it("redacts personal content and summary from audit arguments, and schemas reject unknown fields", () => {
    const tools = createContextTools(createFakePersonalDb().client);
    const write = tools.find(t => t.name === "context.write")!;
    expect(write.auditArguments({ scope: "personal", summary: "secret", reason: "private", changes: [{ path: "a.md", content: "hidden" }] })).toEqual({ scope: "personal", paths: ["a.md"], action: "write" });
    for (const tool of tools) expect(tool.parse({ unknown: "value" }).ok).toBe(false);
  });


  const run = (kind: string): AgentRunSpec => ({
    id: parseAgentRunId("22222222-2222-4222-8222-222222222222"), kind, workspaceId, trigger: { type: "manual", requestedBy: userId },
    onBehalfOf: userId, execution: { target: { type: "host", hostId: parseHostId("mac") }, adapterId: "claude-terminal" },
    toolset: { nativeTools: [], mcpServers: [], skills: [], instructions: [] }, computer: { type: "host_computer", computerId: "mac", workingDirectory: "/w" },
    harness: "claude", model: null, instructions: "", inputs: { contextVersionId: "55555555-5555-4555-8555-555555555555" }, permissions: [], output: { type: "text" },
  } as unknown as AgentRunSpec);
  const setup = () => {
    const db = createFakePersonalDb({ "home-1": { is_home: true, owner_user_id: userId } });
    const tools = createContextTools(db.client);
    const call = (name: string, caller: ToolCaller, input: unknown) => tools.find(t => t.name === name)!.run(caller, input);
    return { call };
  };
  const cli = personCaller({ workspaceId, userId, via: "cli" });

  it("returns only MEMORY.md for a personal read without paths", async () => {
    const { call } = setup();
    await call("context.write", cli, { scope: "personal", summary: "s", changes: [{ path: "a.md", content: "# A\nsecret body", baseSha: null }] });
    const result = await call("context.read", cli, { scope: "personal" }) as { output: { documents: Array<{ path: string; content: string }> } };
    expect(result.output.documents.map(d => d.path)).toEqual(["MEMORY.md"]);
    expect(result.output.documents[0]!.content).not.toContain("secret body");
  });

  it("records a local agent over MCP as an agent, not as the person", async () => {
    const { call } = setup();
    await call("context.write", personCaller({ workspaceId, userId, via: "mcp" }), { scope: "personal", summary: "s", changes: [{ path: "a.md", content: "x", baseSha: null }] });
    await call("context.write", cli, { scope: "personal", summary: "s", changes: [{ path: "b.md", content: "y", baseSha: null }] });
    const list = await call("context.list", cli, { scope: "personal" }) as { output: { documents: Array<{ path: string; lastEditedBy: string }> } };
    expect(Object.fromEntries(list.output.documents.map(d => [d.path, d.lastEditedBy]))).toEqual({ "a.md": "agent", "b.md": "person" });

  });

  it("refuses deletes from Home and from team scope, and refuses personal scope to routines", async () => {
    const { call } = setup();
    await call("context.write", cli, { scope: "personal", summary: "s", changes: [{ path: "a.md", content: "x", baseSha: null }] });
    const home = { ...ownerRunCaller(run("interactive")), sessionId: "home-1" };
    expect(await call("context.write", home, { scope: "personal", summary: "rm", changes: [{ path: "a.md", delete: true }] })).toMatchObject({ status: "refused", code: "delete_not_allowed" });
    expect(await call("context.write", runCaller(run("routine")), { summary: "rm", reason: "r", changes: [{ path: "a.md", delete: true }] })).toMatchObject({ status: "refused", code: "delete_not_supported" });
    expect(await call("context.read", runCaller(run("routine")), { scope: "personal", paths: ["a.md"] })).toMatchObject({ status: "refused", code: "scope_not_visible" });
  });

  it("keeps edit and delete audit rows free of content, summary and reason", () => {
    const tools = createContextTools(createFakePersonalDb().client);
    const audit = (name: string, input: unknown) => tools.find(t => t.name === name)!.auditArguments(input);
    expect(audit("context.edit", { scope: "personal", path: "a.md", summary: "secret", reason: "why", edits: [{ old_text: "a", new_text: "b" }] })).toEqual({ scope: "personal", paths: ["a.md"], action: "edit" });
    expect(audit("context.write", { scope: "personal", summary: "secret", changes: [{ path: "a.md", delete: true }] })).toEqual({ scope: "personal", paths: ["a.md"], action: "delete" });
    expect(audit("context.read", { scope: "personal", paths: ["a.md"] })).toEqual({ scope: "personal", paths: ["a.md"], action: "read" });
  });
});
