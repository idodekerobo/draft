import { describe, expect, it } from "bun:test";
import { parseCodexRolloutJsonl } from "../../harnesses/codex/parse-rollout";

const line = (timestamp: string, type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload });
const message = (role: string, kind: string, text: string) => ({ type: "message", role, content: [{ type: kind, text }] });

describe("parseCodexRolloutJsonl", () => {
  const raw = [
    line("2026-12-02T18:39:35.000Z", "session_meta", { id: "t1" }),
    line("2026-12-02T18:39:36.000Z", "response_item", message("developer", "input_text", "You are Codex")),
    line("2026-12-02T18:39:37.000Z", "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo" }, { type: "input_text", text: "<environment_context>cwd</environment_context>" }] }),
    line("2026-12-02T18:39:38.000Z", "response_item", message("user", "input_text", "Is Acme still a customer?")),
    line("2026-12-02T18:39:39.000Z", "response_item", { type: "reasoning", summary: [] }),
    line("2026-12-02T18:39:40.000Z", "response_item", { type: "custom_tool_call", name: "exec", input: "ls" }),
    line("2026-12-02T18:39:41.000Z", "response_item", message("assistant", "output_text", "I will check the contract.")),
    line("2026-12-02T18:39:50.000Z", "event_msg", { type: "task_complete" }),
    "not json",
  ].join("\n");

  it("keeps what the person and the agent said, and drops setup, tools and reasoning", () => {
    expect(parseCodexRolloutJsonl(raw).messages).toEqual([
      { role: "user", content: "Is Acme still a customer?" },
      { role: "assistant", content: "I will check the contract." },
    ]);
  });

  it("takes the start and end from the earliest and latest line", () => {
    const parsed = parseCodexRolloutJsonl(raw);
    expect(parsed.startedAt).toBe("2026-12-02T18:39:35.000Z");
    expect(parsed.endedAt).toBe("2026-12-02T18:39:50.000Z");
  });

  it("returns nothing for an empty file", () => {
    expect(parseCodexRolloutJsonl("")).toEqual({ messages: [], startedAt: null, endedAt: null });
  });
});
