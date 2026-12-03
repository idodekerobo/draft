import type { ParsedTranscript } from "../claude/parse-transcript";

interface RolloutLine {
  timestamp?: string;
  type?: string;
  payload?: { type?: string; role?: string; content?: Array<{ type?: string; text?: string }> };
}

// Codex adds these to the first user messages. They are setup, not something a person said.
const INJECTED_PREFIXES = ["# AGENTS.md instructions", "<environment_context>", "<user_instructions>", "<permissions"];

function textOf(content: Array<{ type?: string; text?: string }>, kind: "input_text" | "output_text"): string {
  return content
    .filter((part) => part.type === kind && typeof part.text === "string")
    .map((part) => part.text!.trim())
    .filter((text) => text && !INJECTED_PREFIXES.some((prefix) => text.startsWith(prefix)))
    .join("\n")
    .trim();
}

/**
 * Reads a Codex rollout file (`~/.codex/sessions/.../rollout-<time>-<thread id>.jsonl`) into the user and assistant
 * messages of the session. Tool calls, reasoning and setup messages are left out, as for a Claude Code transcript.
 */
export function parseCodexRolloutJsonl(raw: string): ParsedTranscript {
  const messages: ParsedTranscript["messages"] = [];
  let startedAt: string | null = null;
  let endedAt: string | null = null;

  for (const line of raw.split("\n").filter(Boolean)) {
    let parsed: RolloutLine;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof parsed.timestamp === "string") {
      const time = Date.parse(parsed.timestamp);
      if (!Number.isNaN(time)) {
        if (startedAt === null || time < Date.parse(startedAt)) startedAt = parsed.timestamp;
        if (endedAt === null || time > Date.parse(endedAt)) endedAt = parsed.timestamp;
      }
    }

    const payload = parsed.payload;
    if (parsed.type !== "response_item" || payload?.type !== "message" || !Array.isArray(payload.content)) continue;
    if (payload.role === "user") {
      const text = textOf(payload.content, "input_text");
      if (text) messages.push({ role: "user", content: text });
    } else if (payload.role === "assistant") {
      const text = textOf(payload.content, "output_text");
      if (text) messages.push({ role: "assistant", content: text });
    }
  }

  return { messages, startedAt, endedAt };
}
