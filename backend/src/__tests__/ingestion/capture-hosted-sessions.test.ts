import { describe, expect, it } from "bun:test";
import { gzipSync } from "node:zlib";
import { captureHostedSessions, IDLE_BEFORE_CAPTURE_MS } from "../../ingestion/hosted-sessions/capture-hosted-sessions";

const line = (role: string, text: string, timestamp: string) =>
  JSON.stringify({ type: role, timestamp, message: { role, content: role === "assistant" ? [{ type: "text", text }] : text } });
const TRANSCRIPT = [line("user", "fix the bug", "2026-12-02T10:00:00Z"), line("assistant", "done", "2026-12-02T10:05:00Z")].join("\n");

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "s1", workspace_id: "w1", owner_user_id: "u1", harness: "claude", native_session_id: "native-1",
    folder_name: "repo", started_at: "2026-12-02T09:59:00Z", raw_uploaded_at: "2026-12-02T10:06:00Z", status: "ended", ...overrides,
  };
}

const rolloutLine = (timestamp: string, role: string, kind: string, text: string) =>
  JSON.stringify({ timestamp, type: "response_item", payload: { type: "message", role, content: [{ type: kind, text }] } });
const ROLLOUT = [rolloutLine("2026-12-02T10:00:00Z", "user", "input_text", "is Acme a customer?"), rolloutLine("2026-12-02T10:05:00Z", "assistant", "output_text", "yes, since Nov")].join("\n");

function stubClient(rows: unknown[], options: { tracking?: string | null; transcript?: string } = {}) {
  const calls = { rpc: [] as Array<[string, any]>, marked: [] as unknown[], downloads: [] as string[] };
  const tracking = options.tracking === undefined ? "active" : options.tracking;
  const client: any = {
    rpc: async (name: string, args: any) => {
      calls.rpc.push([name, args]);
      if (name === "sessions_to_capture") return { data: rows, error: null };
      return { data: { session_id: "cs1" }, error: null };
    },
    from: (table: string) => ({
      select: () => ({ eq: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: tracking ? { status: tracking } : null }) }) }) }) }),
      update: (values: unknown) => ({ eq: async () => { if (table === "sessions") calls.marked.push(values); return { error: null }; } }),
    }),
    storage: { from: () => ({ download: async (path: string) => { calls.downloads.push(path); return { data: new Blob([gzipSync(options.transcript ?? TRANSCRIPT)]), error: null }; } }) },
  };
  return { client, calls };
}

describe("captureHostedSessions", () => {
  it("asks for sessions idle for 30 minutes", async () => {
    const now = new Date("2026-12-02T12:00:00Z");
    const { client, calls } = stubClient([]);
    await captureHostedSessions(client, now);
    expect(calls.rpc[0]![1].p_idle_before).toBe(new Date(now.getTime() - IDLE_BEFORE_CAPTURE_MS).toISOString());
  });

  it("persists a Claude session under the hook's provider and external id, then marks it captured", async () => {
    const { client, calls } = stubClient([candidate()]);
    const result = await captureHostedSessions(client);
    expect(result).toEqual({ captured: 1, skipped: 0, failed: 0 });
    const persist = calls.rpc.find(([name]) => name === "replace_captured_session_messages")![1];
    expect(persist.p_provider).toBe("claude-code-session");
    expect(persist.p_external_session_id).toBe("native-1");
    expect(persist.p_user_id).toBe("u1");
    expect(persist.p_messages).toHaveLength(2);
    expect(calls.downloads).toEqual(["w1/s1/root.jsonl.gz"]);
    expect(calls.marked).toEqual([{ captured_through: "2026-12-02T10:06:00Z" }]);
  });

  it("persists a Codex session from its rollout file under the codex-session provider", async () => {
    const { client, calls } = stubClient([candidate({ harness: "codex" })], { transcript: ROLLOUT });
    expect(await captureHostedSessions(client)).toEqual({ captured: 1, skipped: 0, failed: 0 });
    const persist = calls.rpc.find(([name]) => name === "replace_captured_session_messages")![1];
    expect(persist.p_provider).toBe("codex-session");
    expect(persist.p_messages).toHaveLength(2);
    expect(calls.marked).toHaveLength(1);
  });

  it("marks a session with no messages captured without persisting it, and skips other harnesses", async () => {
    const empty = stubClient([candidate({ harness: "codex" }), candidate({ id: "s2", harness: "gemini" })], { transcript: "" });
    expect(await captureHostedSessions(empty.client)).toEqual({ captured: 0, skipped: 2, failed: 0 });
    expect(empty.calls.rpc.some(([name]) => name === "replace_captured_session_messages")).toBe(false);
    expect(empty.calls.marked).toHaveLength(2);
  });

  it("persists nothing when the workspace turned session tracking off", async () => {
    const { client, calls } = stubClient([candidate()], { tracking: null });
    expect(await captureHostedSessions(client)).toEqual({ captured: 0, skipped: 1, failed: 0 });
    expect(calls.rpc.some(([name]) => name === "replace_captured_session_messages")).toBe(false);
  });
});
