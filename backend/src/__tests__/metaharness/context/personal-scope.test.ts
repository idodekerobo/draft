import { describe, expect, it } from "bun:test";
import { parseAgentRunId, parseHostId, parseUserId, parseWorkspaceId, type AgentRunSpec } from "draft-core/run-spec";
import { ownerRunCaller, personCaller, runCaller, type ToolCaller, type UserCallSurface } from "draft-core/tools";
import { canDeletePersonal, personalScope } from "../../../metaharness/context/personal-scope";
import { createFakePersonalDb } from "./fake-personal-memory-db";

const WS = "11111111-1111-4111-8111-111111111111";
const ME = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";

const db = createFakePersonalDb({
  "home-me": { is_home: true, owner_user_id: ME },
  "home-other": { is_home: true, owner_user_id: OTHER },
  "cloud-me": { is_home: false, owner_user_id: ME },
});

const run = (kind: AgentRunSpec["kind"], onBehalfOf: string | null): AgentRunSpec => ({
  id: parseAgentRunId("22222222-2222-4222-8222-222222222222"),
  kind,
  workspaceId: parseWorkspaceId(WS),
  trigger: { type: "manual", requestedBy: parseUserId(ME) },
  onBehalfOf: onBehalfOf ? parseUserId(onBehalfOf) : null,
  execution: { target: { type: "host", hostId: parseHostId("mac") }, adapterId: "claude-terminal" },
  toolset: { nativeTools: [], mcpServers: [], skills: [], instructions: [] },
  computer: { type: "host_computer", computerId: "mac", workingDirectory: "/work" },
  harness: "claude",
  model: null,
  instructions: "",
  inputs: { contextVersionId: "55555555-5555-4555-8555-555555555555" },
  permissions: [],
  output: { type: "text" },
} as unknown as AgentRunSpec);

const person = (via: UserCallSurface, extra: Partial<ToolCaller> = {}): ToolCaller =>
  ({ ...personCaller({ userId: parseUserId(ME), workspaceId: parseWorkspaceId(WS), via }), ...extra });
const ownerRun = (sessionId?: string): ToolCaller => ({ ...ownerRunCaller(run("home" as AgentRunSpec["kind"], ME)), ...(sessionId ? { sessionId } : {}) });

describe("personalScope", () => {
  it("allows a person through the CLI and a local agent through MCP, with no session", async () => {
    for (const via of ["cli", "mcp", "web_app", "desktop_app"] as const) {
      expect(await personalScope(db.client, person(via))).toEqual({ ok: true, owner: { workspaceId: WS, userId: ME } });
    }
  });
  it("allows Home: the owner's run in the owner's Home session", async () => {
    expect((await personalScope(db.client, ownerRun("home-me"))).ok).toBe(true);
  });
  it("refuses Home of another owner", async () => {
    const result = await personalScope(db.client, { ...ownerRun("home-other") });
    expect(result.ok).toBe(false);
  });
  it("refuses an owner run with no session", async () => {
    expect((await personalScope(db.client, ownerRun())).ok).toBe(false);
  });
  it("refuses routine and synthesis runs", async () => {
    expect((await personalScope(db.client, runCaller(run("routine", ME)))).ok).toBe(false);
    expect((await personalScope(db.client, runCaller(run("synthesis" as AgentRunSpec["kind"], null)))).ok).toBe(false);
  });
  it("refuses a person's MCP call from a normal cloud session", async () => {
    expect((await personalScope(db.client, person("mcp", { sessionId: "cloud-me" }))).ok).toBe(false);
  });
  it("refuses a person's call that carries a requesting run in a normal session", async () => {
    const caller = person("mcp", { requestingRun: { id: "run-9", sessionId: "cloud-me" } });
    expect((await personalScope(db.client, caller)).ok).toBe(false);
  });
  it("refuses a requesting run that has no session", async () => {
    const caller = person("mcp", { requestingRun: { id: "run-9", sessionId: null } });
    expect((await personalScope(db.client, caller)).ok).toBe(false);
  });
  it("answers with scope_not_visible", async () => {
    const result = await personalScope(db.client, runCaller(run("routine", ME)));
    expect(result.ok === false && result.refusal).toMatchObject({ status: "refused", code: "scope_not_visible" });
  });
});

describe("canDeletePersonal", () => {
  it("allows a person through the CLI or app only", () => {
    expect(canDeletePersonal(person("cli"))).toBe(true);
    expect(canDeletePersonal(person("web_app"))).toBe(true);
    expect(canDeletePersonal(person("mcp"))).toBe(false);
    expect(canDeletePersonal(ownerRun("home-me"))).toBe(false);
    expect(canDeletePersonal(runCaller(run("routine", ME)))).toBe(false);
  });
});
