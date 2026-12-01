import { describe, expect, it } from "bun:test";

process.env.SUPABASE_URL = process.env.SUPABASE_URL ?? "https://supabase.example.test";
process.env.SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY ?? "publishable-key";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? "service-key";
process.env.INFERENCE_CREDENTIAL_KEK_V1 ??= Buffer.alloc(32, 7).toString("base64");
process.env.INFERENCE_CREDENTIAL_KEK_V2 ??= Buffer.alloc(32, 7).toString("base64");

const { parseUserId, parseWorkspaceId } = await import("draft-core/run-spec");
const { personCaller, runCaller } = await import("draft-core/tools");
const { SANDBOX_RUN_DIRECTORY, sandboxComputer, sandboxExecution, parseAgentRunId, parseContextVersionId, parseScheduledTaskId, parseIsoTimestamp } = await import("draft-core/run-spec");
const { encryptCredentialPayload, CURRENT_CREDENTIAL_KEY_VERSION } = await import("../../../credentials/crypto");
const { createIntegrationTools } = await import("../../../metaharness/tools/definitions/integrations");
const { invokeTool } = await import("../../../metaharness/tools/invoke-tool");
const { ToolRegistry } = await import("../../../metaharness/tools/tool-registry");
const { fakeClient, fakeDb } = await import("../../routines/fake-client");
import type { AgentRunSpec } from "draft-core/run-spec";
import type { AnyDraftToolPermission, ToolCaller } from "draft-core/tools";

const WS = "11111111-1111-4111-8111-111111111111";
const OWNER = "44444444-4444-4444-8444-444444444444";
const TEAMMATE = "55555555-5555-4555-8555-555555555555";
const person = (userId: string) => personCaller({ userId: parseUserId(userId), workspaceId: parseWorkspaceId(WS), via: "cli" });

function credential(id: string, provider: string, token: string) {
  return {
    id, workspace_id: WS, provider, status: "active", expires_at: null,
    encrypted_payload: encryptCredentialPayload(JSON.stringify({ api_token: token, webhook_secret: "whsec", webhook_endpoint_id: "hook" }), CURRENT_CREDENTIAL_KEY_VERSION),
    encryption_key_version: CURRENT_CREDENTIAL_KEY_VERSION,
  };
}

function seed() {
  return fakeDb({
    connections: [
      { id: "ff", workspace_id: WS, provider: "fireflies", connected_by_user_id: OWNER, credential_id: "ff-cred", status: "active" },
      { id: "gr", workspace_id: WS, provider: "granola", connected_by_user_id: OWNER, credential_id: "gr-cred", status: "active" },
      { id: "gr-shared", workspace_id: WS, provider: "granola", connected_by_user_id: null, credential_id: "gr-shared-cred", status: "active" },
    ],
    credentials: [
      credential("ff-cred", "fireflies", "ff-token"),
      credential("gr-cred", "granola", "gr-token"),
      credential("gr-shared-cred", "granola", "workspace-token"),
    ],
  });
}

type Call = { url: string; method: string; body: string; authorization: string | null };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function meetingFetch(calls: Call[], handlers: (call: Call) => Response) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const call = {
      url: String(request?.url ?? input),
      method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
      body: typeof init?.body === "string" ? init.body : "",
      authorization: (init?.headers as Record<string, string> | undefined)?.Authorization ?? request?.headers.get("Authorization") ?? null,
    };
    calls.push(call);
    return handlers(call);
  }) as unknown as typeof fetch;
}

function setup(fetchFn: typeof fetch) {
  const db = seed();
  const registry = new ToolRegistry(createIntegrationTools(fakeClient(db), { fireflies: { fetch: fetchFn }, granola: { fetch: fetchFn } }));
  const audits: Array<{ arguments: unknown }> = [];
  const invoke = (caller: ToolCaller, tool: string, input: unknown) =>
    invokeTool({ registry, audit: async (entry) => { audits.push(entry as never); }, authorizeUser: async () => null }, caller, tool, input);
  return { invoke, audits };
}

const routine = (permissions: AnyDraftToolPermission[]): AgentRunSpec => ({
  id: parseAgentRunId("33333333-3333-4333-8333-333333333333"), kind: "routine",
  workspaceId: parseWorkspaceId(WS),
  trigger: { type: "cron", scheduledTaskId: parseScheduledTaskId("66666666-6666-4666-8666-666666666666"), occurrenceAt: parseIsoTimestamp("2026-11-11T09:00:00.000Z") },
  onBehalfOf: parseUserId(OWNER),
  execution: sandboxExecution("claude-print"), toolset: { nativeTools: [], mcpServers: [], skills: [], instructions: [] }, computer: sandboxComputer("open", SANDBOX_RUN_DIRECTORY),
  harness: "claude", model: null, instructions: "", inputs: { contextVersionId: parseContextVersionId("77777777-7777-4777-8777-777777777777") },
  permissions, output: { type: "text" },
});

describe("meeting tools", () => {
  it("lists recent Fireflies meetings, pages with a cursor, and refuses content without a query", async () => {
    const calls: Call[] = [];
    const { invoke, audits } = setup(meetingFetch(calls, (call) => {
      const body = JSON.parse(call.body) as { variables: { skip: number; keyword: string | null } };
      const page = body.variables.skip === 0
        ? [{ id: "a", title: "Standup", date: 1763550000000 }, { id: "b", title: "Plan", date: "2026-11-20T15:00:00.000Z" }]
        : [{ id: "c", title: "Retro", date: "2026-11-21T15:00:00.000Z" }];
      return jsonResponse({ data: { transcripts: page } });
    }));
    const first = await invoke(person(OWNER), "connections.search", { provider: "fireflies", limit: 2 });
    expect(first).toMatchObject({ status: "ok", output: { provider: "fireflies", content: null, results: [{ id: "a", title: "Standup", snippet: "" }, { id: "b" }] } });
    const cursor = (first as { output: { nextCursor: string } }).output.nextCursor;
    const second = await invoke(person(OWNER), "connections.search", { provider: "fireflies", limit: 2, cursor });
    expect(second).toMatchObject({ status: "ok", output: { results: [{ id: "c" }], nextCursor: null } });
    expect(JSON.parse(calls[1]!.body).variables.skip).toBe(2);
    expect(JSON.parse(calls[0]!.body).variables.keyword).toBeNull();
    expect(calls.every((call) => call.authorization === "Bearer ff-token")).toBe(true);
    expect(await invoke(person(OWNER), "connections.search", { provider: "fireflies", content: "title" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(JSON.stringify(audits)).not.toContain("Standup");
  });

  it("searches Fireflies titles by default and transcripts by request, and refuses summary search", async () => {
    const calls: Call[] = [];
    const { invoke } = setup(meetingFetch(calls, () => jsonResponse({ data: { transcripts: [{ id: "a", title: "Roadmap", date: "2026-11-20" }] } })));
    expect(await invoke(person(OWNER), "connections.search", { provider: "fireflies", query: "roadmap" })).toMatchObject({ status: "ok", output: { content: "title" } });
    expect(JSON.parse(calls[0]!.body).variables.scope).toBe("title");
    await invoke(person(OWNER), "connections.search", { provider: "fireflies", query: "roadmap", content: "transcript" });
    expect(JSON.parse(calls[1]!.body).variables.scope).toBe("sentences");
    expect(await invoke(person(OWNER), "connections.search", { provider: "fireflies", query: "roadmap", content: "notes" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(calls).toHaveLength(2);
  });

  it("reads Fireflies notes without sentences, and pages a transcript", async () => {
    const calls: Call[] = [];
    const { invoke } = setup(meetingFetch(calls, (call) => {
      const body = JSON.parse(call.body) as { query: string };
      if (body.query.includes("sentences")) {
        return jsonResponse({ data: { transcript: { id: "a", title: "Standup", date: "2026-11-20", sentences: [{ speaker_name: "Ada", text: "hello" }, { speaker_name: "Bea", text: "world" }] } } });
      }
      return jsonResponse({ data: { transcript: { id: "a", title: "Standup", date: "2026-11-20", summary: { overview: "We shipped it.", action_items: "Send the note." } } } });
    }));
    const notes = await invoke(person(OWNER), "connections.read", { provider: "fireflies", meetingId: "a" });
    expect(notes).toMatchObject({ status: "ok", output: { content: "notes", text: "We shipped it.\n\nSend the note.", truncated: false } });
    expect(calls[0]!.body).not.toContain("sentences");
    const transcript = await invoke(person(OWNER), "connections.read", { provider: "fireflies", meetingId: "a", content: "transcript", maxBytes: 8 });
    expect(transcript).toMatchObject({ status: "ok", output: { content: "transcript", truncated: true } });
    const text = (transcript as { output: { text: string; nextCursor: string } }).output;
    expect(text.text.startsWith("Ada:")).toBe(true);
    expect(text.text).not.toContain("We shipped");
    const rest = await invoke(person(OWNER), "connections.read", { provider: "fireflies", meetingId: "a", content: "transcript", maxBytes: 80, cursor: text.nextCursor });
    expect((rest as { output: { text: string } }).output.text).toContain("world");
  });

  it("uses the person's Granola key, defaults search to notes, and refuses a title search and a long page", async () => {
    const calls: Call[] = [];
    const { invoke } = setup(meetingFetch(calls, (call) => {
      if (call.method === "GET") return jsonResponse({ notes: [{ id: "n1", title: "Today", created_at: "2026-11-20T12:00:00.000Z" }], hasMore: false, cursor: null });
      return jsonResponse({ notes: [{ id: "n1", title: "Roadmap", meeting_at: "2026-11-20T12:00:00.000Z", passages: [{ text: "the plan", start_time: "00:01:00" }] }], hasMore: true, cursor: "g2", completion_status: "incomplete" });
    }));
    expect(await invoke(person(OWNER), "connections.search", { provider: "granola", limit: 5 })).toMatchObject({ status: "ok", output: { content: null, results: [{ id: "n1", title: "Today", snippet: "" }] } });
    expect(calls[0]!.authorization).toBe("Bearer gr-token");
    expect(calls[0]!.url).toContain("/notes?");
    const searched = await invoke(person(OWNER), "connections.search", { provider: "granola", query: "roadmap" });
    expect(searched).toMatchObject({ status: "ok", output: { content: "notes", incomplete: true, results: [{ snippet: "the plan" }] } });
    expect(JSON.parse(calls[1]!.body)).toMatchObject({ keywords: ["roadmap"], page_size: 20 });
    await invoke(person(OWNER), "connections.search", { provider: "granola", query: "roadmap", cursor: "g2" });
    expect(JSON.parse(calls[2]!.body)).toEqual({ page_size: 20, cursor: "g2" });
    expect(await invoke(person(OWNER), "connections.search", { provider: "granola", query: "roadmap", content: "title" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(await invoke(person(OWNER), "connections.search", { provider: "granola", limit: 31 })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(calls).toHaveLength(3);
  });

  it("reads a Granola note without its transcript, and starts a transcript at fromTime", async () => {
    const calls: Call[] = [];
    const { invoke } = setup(meetingFetch(calls, (call) => {
      if (call.url.endsWith("/transcript") || call.url.includes("/transcript?")) {
        return jsonResponse({ transcript: [{ speaker: { source: "mic", name: "Ada" }, text: "hello there" }], hasMore: false, cursor: null });
      }
      return jsonResponse({ id: "n1", title: "Roadmap", created_at: "2026-11-20T12:00:00.000Z", summary: "The written note." });
    }));
    const notes = await invoke(person(OWNER), "connections.read", { provider: "granola", meetingId: "n1" });
    expect(notes).toMatchObject({ status: "ok", output: { content: "notes", text: "The written note." } });
    expect(calls[0]!.url).not.toContain("transcript");
    const transcript = await invoke(person(OWNER), "connections.read", { provider: "granola", meetingId: "n1", content: "transcript", fromTime: "00:01:00" });
    expect(transcript).toMatchObject({ status: "ok", output: { content: "transcript", text: "Ada: hello there" } });
    expect(calls[1]!.url).toContain("from_time=00%3A01%3A00");
    expect(await invoke(person(OWNER), "connections.read", { provider: "granola", meetingId: "n1", fromTime: "00:01:00" })).toMatchObject({ status: "refused", code: "invalid_input" });
  });

  it("refuses a teammate, a workspace Granola key, a routine, and a bad cursor", async () => {
    const calls: Call[] = [];
    const { invoke } = setup(meetingFetch(calls, (call) => jsonResponse({ error: "bad" }, call.url.includes("cursor") ? 400 : 200)));
    expect(await invoke(person(TEAMMATE), "connections.search", { provider: "fireflies" })).toMatchObject({ status: "refused", code: "not_connected" });
    const onlyShared = fakeDb({
      connections: [{ id: "gr-shared", workspace_id: WS, provider: "granola", connected_by_user_id: null, credential_id: "gr-shared-cred", status: "active" }],
      credentials: [credential("gr-shared-cred", "granola", "workspace-token")],
    });
    const shared = new ToolRegistry(createIntegrationTools(fakeClient(onlyShared), { granola: { fetch: meetingFetch(calls, () => jsonResponse({})) } }));
    const sharedResult = await invokeTool({ registry: shared, audit: async () => {}, authorizeUser: async () => null }, person(OWNER), "connections.search", { provider: "granola" });
    expect(sharedResult).toMatchObject({ status: "refused", code: "not_connected" });
    expect(await invoke(runCaller(routine([])), "connections.search", { provider: "fireflies" })).toMatchObject({ status: "denied", code: "not_permitted" });
    expect(await invoke(runCaller(routine([{ tool: "connections.search", provider: "fireflies" }])), "connections.search", { provider: "fireflies" })).toMatchObject({ status: "refused", code: "meeting_requires_person" });
    expect(await invoke(person(OWNER), "connections.search", { provider: "granola", cursor: "not-ours" })).toMatchObject({ status: "refused", code: "invalid_cursor" });
    expect(await invoke(person(OWNER), "connections.search", { provider: "gmail" })).toMatchObject({ status: "refused", code: "invalid_input" });
  });
});
