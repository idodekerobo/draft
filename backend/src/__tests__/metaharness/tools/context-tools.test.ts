import { describe, expect, it } from "bun:test";
import { parseAgentRunId, parseContextVersionId, parseHostId, parseUserId, parseWorkspaceId, type AgentRunSpec } from "draft-core/run-spec";
import { personCaller, runCaller, type AnyDraftToolPermission } from "draft-core/tools";
import { invokeTool, type ToolCallRecord } from "../../../metaharness/tools/invoke-tool";
import { MAX_CONFLICTED_WRITES } from "../../../metaharness/tools/definitions/context";
import { sha256 } from "../../../metaharness/context/context-version-files";
import { createFakeContextDb } from "../context/fake-context-db";
import { createDraftToolRegistry } from "../../../metaharness/tools/definitions";

const WS = "11111111-1111-4111-8111-111111111111";

function setup(files: Record<string, string>, permissions: AnyDraftToolPermission[]) {
  const db = createFakeContextDb(files);
  const run: AgentRunSpec = {
    id: parseAgentRunId("22222222-2222-4222-8222-222222222222"),
    kind: "routine",
    workspaceId: parseWorkspaceId(WS),
    trigger: { type: "manual", requestedBy: parseUserId("33333333-3333-4333-8333-333333333333") },
    onBehalfOf: null,
    execution: { target: { type: "host", hostId: parseHostId("mac") }, adapterId: "claude-terminal" }, toolset: { nativeTools: [], mcpServers: [], skills: [], instructions: [] }, computer: { type: "host_computer", computerId: "mac", workingDirectory: "/work" },
    harness: "claude",
    model: null,
    instructions: "",
    inputs: { contextVersionId: parseContextVersionId(db.pointer()!) },
    permissions,
    output: { type: "text" },
  };
  const caller = runCaller(run);
  const audits: ToolCallRecord[] = [];
  const deps = {
    registry: createDraftToolRegistry(db.client),
    audit: async (record: ToolCallRecord) => {
      audits.push(record);
      if (record.caller.origin.kind === "run") db.toolCalls.push({ tool_name: record.toolName, status: record.status, agent_run_id: record.caller.origin.run.id });
    },
  };
  return { db, caller, deps, audits, call: (name: string, args: unknown) => invokeTool(deps, caller, name, name.startsWith("context.") && (name === "context.write" || name === "context.edit") ? { reason: "test reason", ...(args as object) } : args),
    callBare: (name: string, args: unknown) => invokeTool(deps, caller, name, args) };
}

describe("context.read", () => {
  it("returns every document with its content and sha when nothing narrows it", async () => {
    const { call, db } = setup({ "a.md": "A", "b.md": "BB" }, [{ tool: "context.read" }]);
    const result = await call("context.read", {});
    expect(result).toMatchObject({ status: "ok", output: { versionId: db.pointer(), versionNumber: 1 } });
    const output = (result as { output: { documents: Array<{ path: string; content: string; sha256: string }> } }).output;
    expect(output.documents).toContainEqual({ path: "b.md", content: "BB", sha256: sha256("BB") });
    expect(output.documents).toHaveLength(2);
  });

  it("returns only the requested paths and names the ones that do not exist", async () => {
    const { call } = setup({ "a.md": "A", "b.md": "B" }, [{ tool: "context.read" }]);
    const result = await call("context.read", { paths: ["a.md", "nope.md"] });
    const output = (result as { output: { documents: Array<{ path: string }>; missing: string[] } }).output;
    expect(output.documents.map((document) => document.path)).toEqual(["a.md"]);
    expect(output.missing).toEqual(["nope.md"]);
  });

  it("narrows by dimension, as the person-facing read always has", async () => {
    const { call } = setup({ "memory/days/2026-11-09.md": "today", "product/index.md": "p" }, [{ tool: "context.read" }]);
    const result = await call("context.read", { dimensions: ["product"] });
    expect((result as { output: { documents: Array<{ path: string }> } }).output.documents.map((d) => d.path)).toEqual(["product/index.md"]);
  });

  it("refuses a bad period request with a code", async () => {
    const { call } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    const result = await call("context.read", { period: "today" });
    expect(result).toMatchObject({ status: "refused", code: "invalid_period", message: expect.stringContaining("period requires exactly one dimension") });
  });
});

describe("context.read history and versions", () => {
  const change = (versionNumber: number, summary: string) => ({
    version_id: `00000000-0000-4000-8000-${String(versionNumber).padStart(12, "0")}`,
    version_number: versionNumber,
    created_at: "2026-11-09T00:00:00.000Z",
    creation_reason: "agent_write",
    agent_run_id: null,
    summary,
  });

  it("cuts a long removal in a history read and returns it whole by log id", async () => {
    const { call, db } = setup({ "a.md": "X".repeat(5_000) }, [{ tool: "context.read" }, { tool: "context.write" }]);
    await call("context.write", { summary: "s", reason: "rewrite", changes: [{ path: "a.md", content: "short" }] });
    db.setHistory("a.md", [{ version_id: db.versionId(2), version_number: 2, created_at: "2026-11-09T00:00:00.000Z", creation_reason: "agent_write", agent_run_id: null, summary: "s", sha256: "x" }]);
    const read = await call("context.read", { paths: ["a.md"], history: 5 });
    const log = (read as { output: { history: Array<{ changes: Array<{ log: { id: string; removed: string; truncated: boolean } }> }> } }).output.history[0]!.changes[0]!.log;
    expect(log.removed).toHaveLength(2_000);
    expect(log.truncated).toBe(true);
    const full = await call("context.read", { logId: log.id });
    expect((full as { output: { logEntry: { removed: string; truncated: boolean } } }).output.logEntry).toMatchObject({ removed: "X".repeat(5_000), truncated: false });
    expect(await call("context.read", { logId: "00000000-0000-4000-8000-0000000000ff" })).toMatchObject({ status: "refused", code: "log_entry_not_found" });
  });

  it("adds the context log entry to a version's history, and finds entries by a word in the reason", async () => {
    const { call, db } = setup({ "a.md": "Status: open" }, [{ tool: "context.read" }, { tool: "context.edit" }]);
    await call("context.edit", { path: "a.md", summary: "s", reason: "PR 12 merged, so the claim is stale", edits: [{ old_text: "open", new_text: "merged" }] });
    db.setHistory("a.md", [{ version_id: db.versionId(2), version_number: 2, created_at: "2026-11-09T00:00:00.000Z", creation_reason: "agent_write", agent_run_id: null, summary: "s", sha256: "x" }]);
    const read = await call("context.read", { paths: ["a.md"], history: 5, historySearch: "stale" });
    expect(read).toMatchObject({ status: "ok" });
    const output = (read as { output: { history: Array<{ changes: Array<{ log?: { reason: string; removed: string; added: string } }> }>; historySearch: Array<{ path: string; reason: string }> } }).output;
    expect(output.history[0]!.changes[0]!.log).toMatchObject({ reason: "PR 12 merged, so the claim is stale", removed: "open", added: "merged" });
    expect(output.historySearch).toEqual([expect.objectContaining({ path: "a.md" })]);
  });

  it("returns no documents for a read that only asks for the log", async () => {
    const { call } = setup({ "a.md": "Status: open" }, [{ tool: "context.read" }, { tool: "context.edit" }]);
    await call("context.edit", { path: "a.md", summary: "s", reason: "stale", edits: [{ old_text: "open", new_text: "merged" }] });
    const read = (await call("context.read", { historySearch: "stale" })) as { output: { documents: unknown[]; historySearch: unknown[] } };
    expect(read.output.documents).toEqual([]);
    expect(read.output.historySearch).toHaveLength(1);
  });

  it("returns the recent changes of each requested document, newest first", async () => {
    const { call, db } = setup({ "company/about.md": "About" }, [{ tool: "context.read" }]);
    db.setHistory("company/about.md", [change(3, "reconcile"), change(1, "seed")]);
    const result = await call("context.read", { paths: ["company/about.md"], history: 5 });
    const output = (result as { output: { history: Array<{ path: string; changes: Array<{ versionNumber: number; summary: string; agentRunId: string | null }> }> } }).output;
    expect(output.history).toEqual([{ path: "company/about.md", changes: [expect.objectContaining({ versionNumber: 3, summary: "reconcile", agentRunId: null }), expect.objectContaining({ versionNumber: 1, summary: "seed" })] }]);
    expect(db.historyCalls).toEqual([expect.objectContaining({ p_path: "company/about.md", p_limit: 5 })]);
  });

  it("limits the changes to the number asked for", async () => {
    const { call, db } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    db.setHistory("a.md", [change(3, "c"), change(2, "b"), change(1, "a")]);
    const result = await call("context.read", { paths: ["a.md"], history: 2 });
    expect((result as { output: { history: Array<{ changes: unknown[] }> } }).output.history[0]!.changes).toHaveLength(2);
  });

  it("leaves history out when it is not asked for, so the output is unchanged", async () => {
    const { call, db } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    const result = await call("context.read", { paths: ["a.md"] });
    expect((result as { output: Record<string, unknown> }).output).not.toHaveProperty("history");
    expect(db.historyCalls).toEqual([]);
  });

  it("refuses history without paths", async () => {
    const { call } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    expect(await call("context.read", { history: 3 })).toMatchObject({ status: "refused", code: "invalid_history" });
  });

  it("gives no history for a path that does not exist", async () => {
    const { call, db } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    const result = await call("context.read", { paths: ["nope.md"], history: 3 });
    expect((result as { output: { history: unknown[]; missing: string[] } }).output).toMatchObject({ history: [], missing: ["nope.md"] });
    expect(db.historyCalls).toEqual([]);
  });

  it("reads the context as it was at an earlier version", async () => {
    const { call, db } = setup({ "a.md": "old text" }, [{ tool: "context.read" }]);
    const first = db.pointer()!;
    db.writeBehindTheScenes({ "a.md": "new text" });
    const latest = await call("context.read", { paths: ["a.md"] });
    expect((latest as { output: { documents: Array<{ content: string }> } }).output.documents[0]!.content).toBe("new text");
    const earlier = await call("context.read", { paths: ["a.md"], versionId: first });
    expect(earlier).toMatchObject({ status: "ok", output: { versionId: first, versionNumber: 1 } });
    expect((earlier as { output: { documents: Array<{ content: string }> } }).output.documents[0]!.content).toBe("old text");
  });

  it("refuses a version id that is not in the workspace", async () => {
    const { call } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    expect(await call("context.read", { versionId: "99999999-9999-4999-8999-999999999999" })).toMatchObject({ status: "refused", code: "version_not_found" });
  });
});

describe("context.list", () => {
  it("lists each dimension that has an index document", async () => {
    const { call } = setup({ "product/index.md": "p", "team/index.md": "t", "notes/x.md": "x" }, [{ tool: "context.list" }]);
    const result = await call("context.list", {});
    expect(result).toMatchObject({ status: "ok", output: { dimensions: [{ name: "product", path: "product/index.md" }, { name: "team", path: "team/index.md" }] } });
  });
});

describe("tools that need a person", () => {
  it("are not offered to a run, and are refused if it asks", async () => {
    const { call, deps, caller } = setup({ "a.md": "A" }, [{ tool: "people.approve" }, { tool: "people.reject" }, { tool: "context.export" }]);
    if (caller.origin.kind !== "run") throw new Error("unreachable");
    expect(deps.registry.listFor(caller.origin.run)).toEqual([]);
    for (const name of ["people.approve", "people.reject", "context.export"]) {
      expect(await call(name, { query: "x", source_item_id: "11111111-1111-4111-8111-111111111111" })).toMatchObject({ status: "denied", code: "caller_not_authorized" });
    }
  });
});

describe("context.write", () => {
  it("refuses a write with no reason", async () => {
    const { callBare, db } = setup({ "a.md": "A" }, [{ tool: "context.write" }]);
    const result = await callBare("context.write", { summary: "s", changes: [{ path: "a.md", content: "B" }] });
    expect(result).toMatchObject({ status: "refused", code: "reason_required" });
    expect(db.versionCount()).toBe(1);
  });

  it("writes one log row for each document with the call's reason, and keeps a long removal in full", async () => {
    const { call, db } = setup({ "a.md": "A".repeat(10_000), "b.md": "B" }, [{ tool: "context.write" }]);
    await call("context.write", { summary: "s", reason: "rewrite", changes: [{ path: "a.md", content: "short" }, { path: "c.md", content: "new doc", baseSha: null }] });
    const logged = (db.rpcCalls[0] as { p_changes: Array<Record<string, any>> }).p_changes;
    expect(logged.map((row) => [row.path, row.type, row.reason])).toEqual([["a.md", "edited", "rewrite"], ["c.md", "created", "rewrite"]]);
    expect(logged[0]!.removed_text).toHaveLength(10_000);
    expect(logged[1]!.added_text).toBe("new doc");
  });

  it("writes through the gateway and audits the paths, not the content", async () => {
    const { call, db, audits } = setup({ "a.md": "A" }, [{ tool: "context.write" }]);
    const result = await call("context.write", { summary: "update a", changes: [{ path: "a.md", content: "A2 body" }] });
    expect(result).toMatchObject({ status: "ok", output: { written: ["a.md"] } });
    expect(db.current()["a.md"].content).toBe("A2 body");
    expect(JSON.stringify(audits[0].arguments)).not.toContain("A2 body");
    expect(audits[0].arguments).toMatchObject({ summary: "update a", changes: [{ path: "a.md", bytes: 7 }] });
  });

  it("returns the conflict with current content so the agent can merge", async () => {
    const { call, db } = setup({ "a.md": "A" }, [{ tool: "context.write" }]);
    db.writeBehindTheScenes({ "a.md": "theirs" });
    const result = await call("context.write", { summary: "s", changes: [{ path: "a.md", content: "mine" }] });
    expect(result).toMatchObject({
      status: "conflict",
      output: { retryable: true, retriesLeft: MAX_CONFLICTED_WRITES - 1, conflicts: [{ path: "a.md", currentContent: "theirs", currentSha: sha256("theirs") }] },
    });
  });

  it("reports what landed and what conflicted from one call", async () => {
    const { call, db } = setup({ "a.md": "A", "b.md": "B" }, [{ tool: "context.write" }]);
    db.writeBehindTheScenes({ "b.md": "theirs" });
    const result = await call("context.write", { summary: "s", changes: [{ path: "a.md", content: "A2" }, { path: "b.md", content: "B2" }] });
    expect(result).toMatchObject({
      status: "conflict",
      output: { written: ["a.md"], retryable: true, conflicts: [{ path: "b.md", currentContent: "theirs" }] },
    });
    expect(db.current()["a.md"].content).toBe("A2");
  });

  it("stops taking writes after the conflict cap and tells the agent to report", async () => {
    const { call, db } = setup({ "a.md": "A" }, [{ tool: "context.write" }]);
    db.writeBehindTheScenes({ "a.md": "theirs" });
    for (let i = 0; i < MAX_CONFLICTED_WRITES; i++) {
      await call("context.write", { summary: "s", changes: [{ path: "a.md", content: "mine" }] });
    }
    const rpcBefore = db.rpcCalls.length;
    const result = await call("context.write", { summary: "s", changes: [{ path: "a.md", content: "mine", baseSha: sha256("theirs") }] });
    expect(result).toMatchObject({ status: "conflict", output: { retryable: false } });
    expect(db.rpcCalls.length).toBe(rpcBefore);
    expect(db.current()["a.md"].content).toBe("theirs");
  });

  it("denies paths outside the permission's limits before anything is written", async () => {
    const { call, db } = setup({ "a.md": "A" }, [{ tool: "context.write", limits: { pathPrefixes: ["memory/"] } }]);
    const result = await call("context.write", { summary: "s", changes: [{ path: "a.md", content: "x" }] });
    expect(result).toMatchObject({ status: "denied", code: "outside_limits" });
    expect(db.versionCount()).toBe(1);
  });

  it("rejects a malformed sha as invalid input", async () => {
    const { call } = setup({ "a.md": "A" }, [{ tool: "context.write" }]);
    const result = await call("context.write", { summary: "s", changes: [{ path: "a.md", content: "x", baseSha: "short" }] });
    expect(result.status).toBe("invalid");
  });

  it("is not available to a run that was not given it", async () => {
    const { call, db } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    const result = await call("context.write", { summary: "s", changes: [{ path: "a.md", content: "x" }] });
    expect(result).toMatchObject({ status: "denied", code: "not_permitted" });
    expect(db.versionCount()).toBe(1);
  });
});

describe("context.edit", () => {
  const EDIT = [{ tool: "context.edit" }] as AnyDraftToolPermission[];

  it("refuses a run that gives no reason, and says it is required", async () => {
    const { callBare, db } = setup({ "a.md": "one" }, EDIT);
    const result = await callBare("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "one", new_text: "two" }] });
    expect(result).toMatchObject({ status: "refused", code: "reason_required" });
    expect(JSON.stringify(result)).toContain("reason is required");
    expect(db.versionCount()).toBe(1);
  });

  it("refuses a reason over 4,000 characters and names the limit and the length", async () => {
    const { call, db } = setup({ "a.md": "one" }, EDIT);
    const result = await call("context.edit", { path: "a.md", summary: "s", reason: "x".repeat(4001), edits: [{ old_text: "one", new_text: "two" }] });
    expect(result).toMatchObject({ status: "refused", code: "text_too_long" });
    expect(JSON.stringify(result)).toContain("reason is 4001 characters; the limit is 4000");
    expect(db.versionCount()).toBe(1);
  });

  it("logs the edit's own old and new text with the reason", async () => {
    const { call, db } = setup({ "a.md": "Status: open" }, EDIT);
    await call("context.edit", { path: "a.md", summary: "s", reason: "PR 12 merged", edits: [{ old_text: "open", new_text: "merged" }] });
    const logged = (db.rpcCalls[0] as { p_changes: Array<Record<string, unknown>> }).p_changes;
    expect(logged).toEqual([expect.objectContaining({ path: "a.md", type: "edited", reason: "PR 12 merged", removed_text: "open", added_text: "merged" })]);
  });

  it("lets a signed-in person edit with no run, as the person, and saves a manual edit", async () => {
    const { deps, db } = setup({ "a.md": "Launch is in Q1." }, EDIT);
    const person = personCaller({ userId: parseUserId("33333333-3333-4333-8333-333333333333"), workspaceId: parseWorkspaceId(WS), via: "cli" });
    const result = await invokeTool({ ...deps, authorizeUser: async () => null }, person, "context.edit", { path: "a.md", summary: "moved", edits: [{ old_text: "Q1", new_text: "Q2" }] });
    expect(result).toMatchObject({ status: "ok", output: { versionNumber: 2 } });
    expect(db.current()["a.md"].content).toBe("Launch is in Q2.");
    expect(db.rpcCalls[0]).toMatchObject({ p_agent_run_id: null, p_actor_user_id: "33333333-3333-4333-8333-333333333333", p_creation_reason: "manual_edit" });
  });

  it("replaces text, and deletes it when new_text is empty, in one saved version", async () => {
    const { call, db } = setup({ "a.md": "Status: open\nOwner: Ada\nNote: stale" }, EDIT);
    const result = await call("context.edit", { path: "a.md", summary: "update status", edits: [{ old_text: "open", new_text: "merged" }, { old_text: "\nNote: stale", new_text: "" }] });
    expect(result).toMatchObject({ status: "ok", output: { versionNumber: 2 } });
    expect(db.current()["a.md"].content).toBe("Status: merged\nOwner: Ada");
    expect(db.versionCount()).toBe(2);
    expect(db.rpcCalls).toHaveLength(1);
  });

  it("applies edits in order, so a later edit can use an earlier one's text", async () => {
    const { call, db } = setup({ "a.md": "one" }, EDIT);
    await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "one", new_text: "two" }, { old_text: "two", new_text: "three" }] });
    expect(db.current()["a.md"].content).toBe("three");
  });

  it("saves nothing when an old_text is missing, and names the edit", async () => {
    const { call, db } = setup({ "a.md": "alpha beta" }, EDIT);
    const result = await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "alpha", new_text: "A" }, { old_text: "gamma", new_text: "G" }] });
    expect(result).toMatchObject({ status: "refused", code: "old_text_not_found" });
    expect(JSON.stringify(result)).toContain("must match the document exactly");
    expect((result as { message: string }).message).toContain("Edit 2");
    expect(db.versionCount()).toBe(1);
    expect(db.current()["a.md"].content).toBe("alpha beta");
  });

  it("saves nothing when an old_text occurs twice", async () => {
    const { call, db } = setup({ "a.md": "cat and cat" }, EDIT);
    const result = await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "cat", new_text: "dog" }] });
    expect(result).toMatchObject({ status: "refused", code: "old_text_not_unique" });
    expect(JSON.stringify(result)).toMatch(/occurs 2 times in a\.md/);
    expect(db.versionCount()).toBe(1);
  });

  it("refuses a document that does not exist", async () => {
    const { call } = setup({ "a.md": "A" }, EDIT);
    expect(await call("context.edit", { path: "nope.md", summary: "s", edits: [{ old_text: "A", new_text: "B" }] })).toMatchObject({ status: "refused", code: "document_not_found" });
  });

  it("inserts a dollar sign in new_text as written", async () => {
    const { call, db } = setup({ "a.md": "price" }, EDIT);
    await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "price", new_text: "$& costs $1" }] });
    expect(db.current()["a.md"].content).toBe("$& costs $1");
  });

  it("keeps another writer's change to a different part of the document", async () => {
    const { call, db } = setup({ "a.md": "first line\nsecond line" }, EDIT);
    db.hooks.beforeCommit = () => db.writeBehindTheScenes({ "a.md": "first line\nsecond CHANGED" });
    const result = await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "first", new_text: "1st" }] });
    expect(result).toMatchObject({ status: "ok" });
    expect(db.current()["a.md"].content).toBe("1st line\nsecond CHANGED");
  });

  it("refuses when the other writer removed the text it edits", async () => {
    const { call, db } = setup({ "a.md": "keep\ndrop" }, EDIT);
    db.hooks.beforeCommit = () => db.writeBehindTheScenes({ "a.md": "keep" });
    const result = await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "drop", new_text: "x" }] });
    expect(result).toMatchObject({ status: "refused", code: "old_text_not_found" });
    expect(JSON.stringify(result)).toContain("Edit 1 (old_text");
    expect(db.current()["a.md"].content).toBe("keep");
  });

  it("counts a conflict toward the same cap as context.write", async () => {
    const { call, db } = setup({ "a.md": "A" }, [...EDIT, { tool: "context.write" }]);
    for (let i = 0; i < MAX_CONFLICTED_WRITES; i++) db.toolCalls.push({ tool_name: i % 2 ? "context.edit" : "context.write", status: "conflict", agent_run_id: "22222222-2222-4222-8222-222222222222" });
    const result = await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "A", new_text: "B" }] });
    expect(result).toMatchObject({ status: "conflict", output: { retryable: false } });
    expect(db.versionCount()).toBe(1);
  });

  it("denies a path outside the permission's limits and audits sizes, not text", async () => {
    const limited = setup({ "a.md": "A" }, [{ tool: "context.edit", limits: { pathPrefixes: ["memory/"] } }]);
    expect(await limited.call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "A", new_text: "B" }] })).toMatchObject({ status: "denied", code: "outside_limits" });
    const { call, audits } = setup({ "a.md": "secret body" }, EDIT);
    await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "secret", new_text: "plain" }] });
    expect(JSON.stringify(audits[0].arguments)).not.toContain("secret");
    expect(audits[0].arguments).toMatchObject({ path: "a.md", edits: [{ oldBytes: 6, newBytes: 5 }] });
  });

  it("is not available to a run that was not given it", async () => {
    const { call } = setup({ "a.md": "A" }, [{ tool: "context.read" }]);
    expect(await call("context.edit", { path: "a.md", summary: "s", edits: [{ old_text: "A", new_text: "B" }] })).toMatchObject({ status: "denied", code: "not_permitted" });
  });
});
