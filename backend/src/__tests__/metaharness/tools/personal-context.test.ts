import { describe, expect, it } from "bun:test";
import { parseUserId, parseWorkspaceId } from "draft-core/run-spec";
import { personCaller } from "draft-core/tools";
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
});
