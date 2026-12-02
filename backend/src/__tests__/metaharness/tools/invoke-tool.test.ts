import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { parseAgentRunId, parseContextVersionId, parseHostId, parseUserId, parseWorkspaceId, type AgentRunKind, type AgentRunSpec } from "draft-core/run-spec";
import { ANY_RUN, personCaller, runCaller, type AnyDraftToolPermission, type ToolCaller } from "draft-core/tools";
import { invokeTool, type ToolCallRecord } from "../../../metaharness/tools/invoke-tool";
import { toHttpResponse } from "../../../metaharness/tools/http-result";
import { toMcpResult } from "../../../metaharness/tools/mcp-result";
import { defineTool, refuse, ToolRegistry } from "../../../metaharness/tools/tool-registry";

function runWith(permissions: AnyDraftToolPermission[], kind: AgentRunKind = "routine"): ToolCaller {
  const run: AgentRunSpec = {
    id: parseAgentRunId("11111111-1111-4111-8111-111111111111"),
    kind,
    workspaceId: parseWorkspaceId("22222222-2222-4222-8222-222222222222"),
    trigger: { type: "manual", requestedBy: parseUserId("33333333-3333-4333-8333-333333333333") },
    onBehalfOf: null,
    execution: { target: { type: "host", hostId: parseHostId("mac") }, adapterId: "claude-terminal" }, toolset: { nativeTools: [], mcpServers: [], skills: [], instructions: [] }, computer: { type: "host_computer", computerId: "mac", workingDirectory: "/work" },
    harness: "claude",
    model: null,
    instructions: "",
    inputs: { contextVersionId: parseContextVersionId("44444444-4444-4444-8444-444444444444") },
    permissions,
    output: { type: "text" },
  };
  return runCaller(run);
}

function setup(options: { authorizeUser?: boolean } = {}) {
  const calls: string[] = [];
  const audits: ToolCallRecord[] = [];
  const registry = new ToolRegistry([
    defineTool({
      name: "context.read",
      description: "read",
      input: z.object({ path: z.string() }),
      handler: async ({ input }) => {
        calls.push(`read:${input.path}`);
        if (input.path === "boom") throw new Error("database exploded");
        if (input.path === "missing") return refuse("not_found", "No such path.");
        return { status: "ok", output: { content: "hello" }, summary: `read ${input.path}` };
      },
    }),
    defineTool({
      name: "context.write",
      description: "write",
      input: z.object({ path: z.string(), content: z.string() }),
      checkLimits: (limits, input) =>
        limits?.pathPrefixes && !limits.pathPrefixes.some((prefix) => input.path.startsWith(prefix))
          ? `${input.path} is outside the allowed paths`
          : null,
      auditArguments: (input) => ({ path: input.path, bytes: input.content.length }),
      handler: async ({ input }) => {
        calls.push(`write:${input.path}`);
        return input.path === "stale.md"
          ? { status: "conflict", output: { currentSha: "abc" } }
          : { status: "ok", output: { sha: "def" } };
      },
    }),
  ]);
  const deps = {
    registry,
    audit: async (record: ToolCallRecord) => {
      audits.push(record);
    },
    authorizeUser: options.authorizeUser === undefined ? undefined : async () => (options.authorizeUser ? null : { status: 403, body: { error: "forbidden" } }),
    now: () => 1_000,
  };
  return { deps, calls, audits };
}

describe("invokeTool", () => {
  it("runs a permitted tool and writes an ok audit row", async () => {
    const { deps, calls, audits } = setup();
    const result = await invokeTool(deps, runWith([{ tool: "context.read" }]), "context.read", { path: "a.md" });
    expect(result).toEqual({ status: "ok", output: { content: "hello" } });
    expect(calls).toEqual(["read:a.md"]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ toolName: "context.read", status: "ok", resultSummary: "read a.md", arguments: { path: "a.md" } });
  });

  it("denies a tool the run was not given, without running it", async () => {
    const { deps, calls, audits } = setup();
    const result = await invokeTool(deps, runWith([{ tool: "context.read" }]), "context.write", { path: "a.md", content: "x" });
    expect(result).toMatchObject({ status: "denied", code: "not_permitted" });
    expect(calls).toEqual([]);
    expect(audits[0]).toMatchObject({ status: "denied", errorCode: "not_permitted" });
  });

  it("denies an unknown tool name", async () => {
    const { deps, audits } = setup();
    const result = await invokeTool(deps, runWith([{ tool: "context.read" }]), "no.such_tool", {});
    expect(result).toMatchObject({ status: "denied", code: "unknown_tool" });
    expect(audits[0]).toMatchObject({ status: "denied" });
  });

  it("reports invalid input and does not run the handler", async () => {
    const { deps, calls, audits } = setup();
    const result = await invokeTool(deps, runWith([{ tool: "context.read" }]), "context.read", { path: 5 });
    expect(result.status).toBe("invalid");
    expect(calls).toEqual([]);
    expect(audits[0]).toMatchObject({ status: "invalid" });
  });

  it("enforces the permission's limits", async () => {
    const { deps, calls, audits } = setup();
    const caller = runWith([{ tool: "context.write", limits: { pathPrefixes: ["memory/"] } }]);
    const denied = await invokeTool(deps, caller, "context.write", { path: "company/about.md", content: "x" });
    expect(denied).toMatchObject({ status: "denied", code: "outside_limits" });
    expect(calls).toEqual([]);
    const allowed = await invokeTool(deps, caller, "context.write", { path: "memory/day.md", content: "x" });
    expect(allowed.status).toBe("ok");
    expect(audits.map((a) => a.status)).toEqual(["denied", "ok"]);
  });

  it("stores the tool's own audit view of its arguments, not the raw content", async () => {
    const { deps, audits } = setup();
    await invokeTool(deps, runWith([{ tool: "context.write" }]), "context.write", { path: "a.md", content: "secret body" });
    expect(audits[0].arguments).toEqual({ path: "a.md", bytes: 11 });
  });

  it("does not persist raw invalid or unauthorized credential arguments", async () => {
    const { deps, audits } = setup();
    await invokeTool(deps, runWith([]), "context.write", { password: "secret", auth_json: "secret" });
    await invokeTool(deps, runWith([{ tool: "context.read" }]), "context.read", { path: 5, token: "secret" });
    expect(audits.map((audit) => audit.arguments)).toEqual([{}, {}]);
    expect(JSON.stringify(audits)).not.toContain("secret");
  });

  it("passes a conflict back to the agent and audits it as a conflict", async () => {
    const { deps, audits } = setup();
    const result = await invokeTool(deps, runWith([{ tool: "context.write" }]), "context.write", { path: "stale.md", content: "x" });
    expect(result).toEqual({ status: "conflict", output: { currentSha: "abc" } });
    expect(audits[0].status).toBe("conflict");
  });

  it("hides handler errors from the agent but keeps them in the audit row", async () => {
    const { deps, audits } = setup();
    const result = await invokeTool(deps, runWith([{ tool: "context.read" }]), "context.read", { path: "boom" });
    expect(result).toMatchObject({ status: "error" });
    expect(JSON.stringify(result)).not.toContain("exploded");
    expect(audits[0]).toMatchObject({ status: "error", resultSummary: "database exploded", errorCode: "handler_error" });
  });

  it("returns a tool's own refusal with its code, and audits it as refused, not as a failure of the tool", async () => {
    const { deps, audits } = setup();
    const result = await invokeTool(deps, runWith([{ tool: "context.read" }]), "context.read", { path: "missing" });
    expect(result).toEqual({ status: "refused", code: "not_found", message: "No such path." });
    expect(audits[0]).toMatchObject({ status: "refused", errorCode: "not_found", resultSummary: "No such path." });

    const http = toHttpResponse(result);
    expect(http.status).toBe(200);
    expect(await http.json()).toEqual({ status: "refused", code: "not_found", message: "No such path." });

    const mcp = toMcpResult(result);
    expect(mcp.isError).toBe(true);
    expect(JSON.parse(mcp.content[0]!.text)).toEqual({ error: "not_found", message: "No such path." });
  });

  it("still returns the result when the audit write fails", async () => {
    const { deps } = setup();
    const failing = { ...deps, audit: async () => { throw new Error("db down"); } };
    const result = await invokeTool(failing, runWith([{ tool: "context.read" }]), "context.read", { path: "a.md" });
    expect(result.status).toBe("ok");
  });

  it("truncates very large audited arguments", async () => {
    const { deps, audits } = setup();
    await invokeTool(deps, runWith([{ tool: "context.read" }]), "context.read", { path: "x".repeat(20_000) });
    expect(audits[0].arguments).toMatchObject({ truncated: true });
  });

  it("denies person callers unless an authorizer allows them", async () => {
    const user = personCaller({ userId: parseUserId("33333333-3333-4333-8333-333333333333"), workspaceId: parseWorkspaceId("22222222-2222-4222-8222-222222222222"), via: "mcp" });
    const none = setup();
    expect(await invokeTool(none.deps, user, "context.read", { path: "a.md" })).toMatchObject({ status: "denied", code: "caller_not_authorized" });
    const allowed = setup({ authorizeUser: true });
    expect((await invokeTool(allowed.deps, user, "context.read", { path: "a.md" })).status).toBe("ok");
  });

  it("passes the refusal's status and body to the edge, and audits the refused call", async () => {
    const user = personCaller({ userId: parseUserId("33333333-3333-4333-8333-333333333333"), workspaceId: parseWorkspaceId("22222222-2222-4222-8222-222222222222"), via: "cli" });
    const refused = setup({ authorizeUser: false });
    const result = await invokeTool(refused.deps, user, "context.read", { path: "a.md" });
    expect(result).toMatchObject({ status: "denied", code: "caller_not_authorized", detail: { status: 403, body: { error: "forbidden" } } });
    expect(refused.calls).toEqual([]);
    expect(refused.audits[0]).toMatchObject({ status: "denied", caller: { origin: { kind: "person", via: "cli" } } });
  });

  it("audits a person's call with the size of what came back", async () => {
    const user = personCaller({ userId: parseUserId("33333333-3333-4333-8333-333333333333"), workspaceId: parseWorkspaceId("22222222-2222-4222-8222-222222222222"), via: "mcp" });
    const allowed = setup({ authorizeUser: true });
    await invokeTool(allowed.deps, user, "context.read", { path: "a.md" });
    expect(allowed.audits[0]).toMatchObject({ caller: { origin: { kind: "person" } }, resultBytes: JSON.stringify({ content: "hello" }).length });
  });

  it("keeps a tool that needs a person away from a run, and away from a run's tool list", async () => {
    const personOnly = defineTool({ name: "sources.search", description: "s", allowedOrigins: ["person"], input: z.object({}), handler: async () => ({ status: "ok", output: {} }) });
    const registry = new ToolRegistry([personOnly]);
    const run = runWith([{ tool: "sources.search" }]);
    if (run.origin.kind !== "run") throw new Error("unreachable");
    const audits: ToolCallRecord[] = [];
    const result = await invokeTool({ registry, audit: async (record) => void audits.push(record) }, run, "sources.search", {});
    expect(result).toMatchObject({ status: "denied", code: "caller_not_authorized" });
    expect(registry.listFor(run.origin.run)).toEqual([]);
    expect(registry.listForUser().map((tool) => tool.name)).toEqual(["sources.search"]);
  });
});

describe("allowedOrigins", () => {
  const USER = parseUserId("33333333-3333-4333-8333-333333333333");
  const WORKSPACE = parseWorkspaceId("22222222-2222-4222-8222-222222222222");

  function gateway() {
    const audits: ToolCallRecord[] = [];
    const registry = new ToolRegistry([
      defineTool({ name: "skills.add", description: "person only", allowedOrigins: ["person"], input: z.object({}), handler: async () => ({ status: "ok", output: { added: true } }) }),
      defineTool({ name: "context.read", description: "person and any run", input: z.object({}), handler: async () => ({ status: "ok", output: { read: true } }) }),
      defineTool({ name: "context.write", description: "any run", allowedOrigins: ANY_RUN, input: z.object({}), handler: async () => ({ status: "ok", output: { wrote: true } }) }),
    ]);
    const deps = { registry, audit: async (record: ToolCallRecord) => void audits.push(record), authorizeUser: async () => null, now: () => 1_000 };
    return { deps, audits };
  }

  it("lets a person call a tool open to people only", async () => {
    const { deps, audits } = gateway();
    const result = await invokeTool(deps, personCaller({ userId: USER, workspaceId: WORKSPACE, via: "mcp" }), "skills.add", {});
    expect(result).toEqual({ status: "ok", output: { added: true } });
    expect(audits[0]).toMatchObject({ caller: { origin: { kind: "person" } } });
  });

  it("refuses a routine run a tool open to people only, even when the run holds a permission for it", async () => {
    const { deps, audits } = gateway();
    const result = await invokeTool(deps, runWith([{ tool: "skills.add" }], "routine"), "skills.add", {});
    expect(result).toMatchObject({ status: "denied", code: "caller_not_authorized" });
    expect(audits[0]).toMatchObject({ status: "denied", errorCode: "caller_not_authorized" });
  });

  it("lets an interactive run call a default tool its permissions grant, and refuses one it was not granted", async () => {
    const { deps } = gateway();
    expect(await invokeTool(deps, runWith([{ tool: "context.read" }], "interactive"), "context.read", {})).toEqual({ status: "ok", output: { read: true } });
    expect(await invokeTool(deps, runWith([], "interactive"), "context.read", {})).toMatchObject({ status: "denied", code: "not_permitted" });
  });

  it("lets every kind of run call a tool open to runs, and refuses a person", async () => {
    const { deps } = gateway();
    expect((await invokeTool(deps, runWith([{ tool: "context.write" }], "synthesis"), "context.write", {})).status).toBe("ok");
    expect((await invokeTool(deps, runWith([{ tool: "context.write" }], "routine"), "context.write", {})).status).toBe("ok");
    expect(await invokeTool(deps, personCaller({ userId: USER, workspaceId: WORKSPACE, via: "mcp" }), "context.write", {})).toMatchObject({ status: "denied", code: "caller_not_authorized" });
  });
});

describe("ToolRegistry", () => {
  it("lists only the tools a run was given", () => {
    const { deps } = setup();
    const caller = runWith([{ tool: "context.write" }]);
    if (caller.origin.kind !== "run") throw new Error("unreachable");
    expect(deps.registry.listFor(caller.origin.run).map((tool) => tool.name)).toEqual(["context.write"]);
  });

  it("refuses to register one tool twice", () => {
    const tool = defineTool({ name: "context.list", description: "", input: z.object({}), handler: async () => ({ status: "ok", output: {} }) });
    expect(() => new ToolRegistry([tool, tool])).toThrow("registered twice");
  });
});

describe("a tool's event", () => {
  const input = z.object({ path: z.string() });
  function eventSetup(event: Parameters<typeof defineTool<"context.write", typeof input>>[0]["event"]) {
    const audits: ToolCallRecord[] = [];
    const registry = new ToolRegistry([
      defineTool({
        name: "context.write", description: "write", input, event,
        handler: async ({ input }) => (input.path === "stale.md" ? { status: "conflict", output: {} } : input.path === "no.md" ? refuse("no", "No.") : { status: "ok", output: { versionId: "v1" } }),
      }),
    ]);
    return { audits, deps: { registry, audit: async (record: ToolCallRecord) => { audits.push(record); }, now: () => 1_000 } };
  }
  const caller = () => runWith([{ tool: "context.write" }]);

  it("goes on the audit record after an ok call, built from the input and the output", async () => {
    const { deps, audits } = eventSetup((input, output) => ({ type: "context_updated", summary: `edited ${input.path}`, contextVersionId: (output as { versionId: string }).versionId }));
    await invokeTool(deps, caller(), "context.write", { path: "a.md" });
    expect(audits[0]!.event).toEqual({ type: "context_updated", summary: "edited a.md", contextVersionId: "v1" });
  });

  it("is left out when the call conflicts or is refused", async () => {
    const { deps, audits } = eventSetup(() => ({ type: "context_updated", summary: "x" }));
    await invokeTool(deps, caller(), "context.write", { path: "stale.md" });
    await invokeTool(deps, caller(), "context.write", { path: "no.md" });
    expect(audits.map((a) => a.event)).toEqual([undefined, undefined]);
  });

  it("is left out when the mapper returns null", async () => {
    const { deps, audits } = eventSetup(() => null);
    await invokeTool(deps, caller(), "context.write", { path: "a.md" });
    expect(audits[0]!.event).toBeUndefined();
  });

  it("does not fail a call that succeeded when the mapper throws", async () => {
    const { deps, audits } = eventSetup(() => { throw new Error("bad mapper"); });
    const result = await invokeTool(deps, caller(), "context.write", { path: "a.md" });
    expect(result.status).toBe("ok");
    expect(audits[0]!.event).toBeUndefined();
  });
});
