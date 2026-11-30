import { describe, expect, it } from "bun:test";
import { agentIdFromFile, parseLiveLine } from "../../../harnesses/claude/parse-live-line";

function parse(record: Record<string, unknown>, position = 0, stream = "root.jsonl") {
  return parseLiveLine({ stream, position, raw: JSON.stringify(record) });
}

const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  uuid: "u-1",
  timestamp: "2026-10-26T20:00:00.000Z",
  message: { role: "user", content },
  ...extra,
});

const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => ({
  type: "assistant",
  uuid: "a-1",
  message: { role: "assistant", content },
  ...extra,
});

describe("parseLiveLine: a message sent mid-turn", () => {
  const prompt = "[Idode via Draft #141302b0] can you also tell me the list of steps?";
  const attachment = (extra: Record<string, unknown> = {}) => ({
    type: "attachment",
    uuid: "att-1",
    timestamp: "2026-11-02T22:10:44.059Z",
    attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind: "human" }, humanTurn: true },
    rendered: [{ content: `<system-reminder>\nThe user sent a new message while you were working:\n${prompt}\n</system-reminder>` }],
    ...extra,
  });

  it("maps a queued_command attachment to one user message with the author tag intact", () => {
    expect(parse(attachment())).toEqual([{ sourceId: "att-1", kind: "user_message", payload: { timestamp: "2026-11-02T22:10:44.059Z", text: prompt } }]);
  });

  it("shows nothing for the queue-operation lines that surround it", () => {
    const content = prompt;
    expect(parse({ type: "queue-operation", operation: "enqueue", timestamp: "2026-11-02T22:10:43.000Z", content })).toEqual([]);
    expect(parse({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", timestamp: "2026-11-02T22:10:44.082Z", content })).toEqual([]);
  });

  it("ignores other attachments and a queued command that is Claude's own bookkeeping", () => {
    expect(parse({ type: "attachment", uuid: "att-2", attachment: { type: "command_permissions", allowedTools: ["Bash"] } })).toEqual([]);
    expect(parse(attachment({ attachment: { type: "queued_command", prompt: "<task-notification>done</task-notification>" } }))).toEqual([]);
  });
});

describe("parseLiveLine: an interrupted tool call", () => {
  it("shows Claude Code's interrupt marker as a note, not as something a person typed", () => {
    for (const marker of ["[Request interrupted by user for tool use]", "[Request interrupted by user]"]) {
      expect(parse(user([{ type: "text", text: marker }]))).toEqual([{ sourceId: "u-1", kind: "session_note", payload: { timestamp: "2026-10-26T20:00:00.000Z", text: marker } }]);
      expect(parse(user(marker))).toEqual([{ sourceId: "u-1", kind: "session_note", payload: { timestamp: "2026-10-26T20:00:00.000Z", text: marker } }]);
    }
  });

  it("still maps a person's message that only mentions an interrupt", () => {
    expect(parse(user("Why did you say [Request interrupted by user] earlier?"))[0]?.kind).toBe("user_message");
  });
});

describe("parseLiveLine: turns", () => {
  it("maps a typed user turn", () => {
    expect(parse(user("Run ls in this folder"))).toEqual([
      { sourceId: "u-1", kind: "user_message", payload: { timestamp: "2026-10-26T20:00:00.000Z", text: "Run ls in this folder" } },
    ]);
  });

  it("unwraps a long paste that Claude Code records inside a pasted_content tag", () => {
    const wrapped = '\n\n<pasted_content id="1177">\n[Dev via Draft] - one\n- two\n</pasted_content id="1177">\n';
    const expected = [{ sourceId: "u-1", kind: "user_message" as const, payload: { timestamp: "2026-10-26T20:00:00.000Z", text: "[Dev via Draft] - one\n- two" } }];
    expect(parse(user(wrapped))).toEqual(expected);
    expect(parse(user([{ type: "text", text: wrapped }]))).toEqual(expected);
  });

  it("maps assistant text, thinking and tool_use blocks in order", () => {
    const events = parse(
      assistant([
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "Looking" },
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
      ]),
    );
    expect(events.map((e) => [e.sourceId, e.kind])).toEqual([
      ["a-1", "thinking"],
      ["a-1#1", "assistant_text"],
      ["a-1#2", "tool_use"],
    ]);
    expect(events[2]!.payload).toMatchObject({ tool_use_id: "t1", name: "Bash", input: { command: "ls" } });
  });

  it("maps a tool result with its tool id and error flag", () => {
    const [event] = parse(user([{ type: "tool_result", tool_use_id: "t1", content: "file.txt", is_error: true }]));
    expect(event).toMatchObject({ kind: "tool_result", payload: { tool_use_id: "t1", content: "file.txt", is_error: true } });
  });

  it("flattens a tool result made of blocks and marks images", () => {
    const [event] = parse(user([{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a" }, { type: "image" }] }]));
    expect(event!.payload.content).toBe("a\n[image]");
  });

  it("keeps typed text next to a tool result in the same line", () => {
    const events = parse(user([{ type: "text", text: "also this" }, { type: "tool_result", tool_use_id: "t1", content: "ok" }]));
    expect(events.map((e) => e.kind)).toEqual(["user_message", "tool_result"]);
  });
});

describe("parseLiveLine: notes and skips", () => {
  it("turns a compact boundary and local command output into notes", () => {
    expect(parse({ type: "system", subtype: "compact_boundary", uuid: "s1" })[0]).toMatchObject({ kind: "session_note", payload: { text: "Conversation compacted" } });
    const [note] = parse(user("<local-command-stdout>\u001b[2mCompacted (ctrl+o)\u001b[22m</local-command-stdout>"));
    expect(note).toMatchObject({ kind: "session_note", payload: { text: "Compacted (ctrl+o)" } });
  });

  it("skips other system lines and unrelated line types", () => {
    for (const type of ["attachment", "api-request", "ai-title", "permission-mode"]) {
      expect(parse({ type, uuid: "x", message: { role: "user", content: "text" } })).toEqual([]);
    }
    expect(parse({ type: "system", subtype: "turn_duration", uuid: "x" })).toEqual([]);
  });

  it("skips meta lines, compact summaries and bookkeeping text", () => {
    expect(parse(user("x", { isMeta: true }))).toEqual([]);
    expect(parse(user("This session is being continued", { isCompactSummary: true }))).toEqual([]);
    for (const text of ["<task-notification>\n<task-id>a1</task-id>\n</task-notification>", "<command-name>/compact</command-name>", "<system-reminder>note</system-reminder>"]) {
      expect(parse(user(text))).toEqual([]);
    }
  });

  it("keeps a typed slash command", () => {
    expect(parse(user("/compact"))[0]!.payload.text).toBe("/compact");
  });

  it("ignores a truncated line", () => {
    expect(parseLiveLine({ stream: "root.jsonl", position: 0, raw: '{"type":"us' })).toEqual([]);
  });
});

describe("parseLiveLine: messages from other agents", () => {
  const idle = JSON.stringify({ type: "idle_notification", from: "test-updater", idleReason: "available", result: "Core tests now pass." });
  const wrapped = `Another Claude session sent a message:\n<teammate-message teammate_id="test-updater" color="blue">\n${idle}\n</teammate-message>\n\nThis came from another Claude session.`;

  it("shows an idle notice as a note about an agent, not as something a person typed", () => {
    expect(parse(user(wrapped))).toEqual([
      {
        sourceId: "u-1",
        kind: "session_note",
        payload: {
          timestamp: "2026-10-26T20:00:00.000Z",
          text: "Message from test-updater",
          agent_message: { from: "test-updater", type: "idle", color: "blue", text: "Core tests now pass." },
        },
      },
    ]);
  });

  it("keeps a plain message and its summary, one note per block", () => {
    const text = '<teammate-message teammate_id="a" summary="Need a call">Which is right?</teammate-message>\n<teammate-message teammate_id="b">Done</teammate-message>';
    const notes = parse(user(text), 0, "subagents/agent-x.jsonl");
    expect(notes.map((n) => n.sourceId)).toEqual(["u-1", "u-1#1"]);
    expect(notes[0]!.payload).toMatchObject({ agent_id: "x", agent_message: { from: "a", type: "message", summary: "Need a call", text: "Which is right?" } });
    expect(notes[1]!.payload).toMatchObject({ agent_message: { from: "b", text: "Done" } });
  });

  describe("a sub-agent's final report", () => {
    const report = "Research report\n\n1. GITHUB\n  - nested point";
    const framed = `<agent-message from="af7d88e9d3a006be7">\n[Subagent hand-back] The text below is the final report.\nThe report follows:\n  Research report\n  \n  1. GITHUB\n    - nested point\n</agent-message>`;
    const origin = { kind: "peer", from: "af7d88e9d3a006be7", name: "general-purpose", handback: true, handbackReportText: report };
    const expected = {
      sourceId: "att-1",
      kind: "session_note" as const,
      payload: {
        timestamp: "2026-11-14T23:10:53.146Z",
        text: "Message from general-purpose",
        agent_message: { from: "general-purpose", type: "handback", text: report },
        agent_lifecycle: { id: "af7d88e9d3a006be7", state: "idle", isError: false },
      },
    };
    const attachment = (extra: Record<string, unknown> = {}) => ({
      type: "attachment",
      uuid: "att-1",
      timestamp: "2026-11-14T23:10:53.146Z",
      attachment: { type: "queued_command", prompt: framed, commandMode: "prompt", origin, ...extra },
    });

    it("reads a mid-turn hand-back from its peer origin", () => {
      expect(parse(attachment())).toEqual([expected]);
    });

    it("reads a hand-back written as a user line", () => {
      expect(parse(user(`Another Claude session sent a message:\n${framed}`, { uuid: "att-1", timestamp: "2026-11-14T23:10:53.146Z", origin }))).toEqual([expected]);
    });

    it("falls back to the wrapper tag when there is no origin, and removes the frame and indent", () => {
      const [note] = parse(attachment({ origin: undefined }));
      expect(note!.payload).toMatchObject({ agent_message: { from: "af7d88e9d3a006be7", type: "handback", text: "Research report\n\n1. GITHUB\n  - nested point" } });
      expect(parse(user(framed))[0]).toMatchObject({ kind: "session_note" });
    });

    it("keeps a peer message that is not a hand-back", () => {
      const peer = { kind: "peer", from: "a1", name: "reviewer", body: "Need a call" };
      expect(parse(attachment({ origin: peer }))[0]!.payload).toMatchObject({ agent_message: { from: "reviewer", type: "message", text: "Need a call" } });
    });

    it("never shows a person's quote of the tag as an agent message", () => {
      expect(parse(attachment({ origin: { kind: "human" } }))[0]).toMatchObject({ kind: "user_message" });
      expect(parse(user(framed, { origin: { kind: "human" } }))[0]).toMatchObject({ kind: "user_message" });
    });
  });

  it("never treats a line a person typed as an agent message", () => {
    expect(parse(user(wrapped, { origin: { kind: "human" } }))[0]).toMatchObject({ kind: "user_message" });
    expect(parse(user("[Idode via Draft #3eb2c942] hello"))[0]).toMatchObject({ kind: "user_message" });
  });
});

describe("parseLiveLine: source ids", () => {
  it("uses the native uuid, else file and offset", () => {
    expect(parse(user("hi"), 7)[0]!.sourceId).toBe("u-1");
    expect(parse(user("hi", { uuid: undefined }), 7)[0]!.sourceId).toBe("root.jsonl:7");
  });
});

describe("parseLiveLine: sub-agents", () => {
  it("reads the agent id from the file name", () => {
    expect(agentIdFromFile("subagents/agent-a754bec9.jsonl")).toBe("a754bec9");
    expect(agentIdFromFile("root.jsonl")).toBeNull();
  });

  it("drops side-chain lines from the root file but keeps them in a sub-agent file", () => {
    const line = assistant([{ type: "text", text: "listing" }], { isSidechain: true });
    expect(parse(line)).toEqual([]);
    const [event] = parse(line, 0, "subagents/agent-a1.jsonl");
    expect(event).toMatchObject({ kind: "assistant_text", payload: { text: "listing", agent_id: "a1" } });
  });
});

describe("parseLiveLine: size limits", () => {
  it("clips long tool output and flags it", () => {
    const [event] = parse(user([{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(50_000) }]));
    expect((event!.payload.content as string).length).toBe(20_000);
    expect(event!.payload.truncated).toBe(true);
  });

  it("clips a large tool input to a string and flags it", () => {
    const [event] = parse(assistant([{ type: "tool_use", id: "t1", name: "Write", input: { content: "y".repeat(50_000) } }]));
    expect(typeof event!.payload.input).toBe("string");
    expect(event!.payload.input_truncated).toBe(true);
  });

  it("clips very long text and flags it", () => {
    const [event] = parse(user("z".repeat(150_000)));
    expect((event!.payload.text as string).length).toBe(100_000);
    expect(event!.payload.truncated).toBe(true);
  });

  it("retains full captured tool output when requested", () => {
    const content = "x".repeat(50_000);
    const line = { stream: "transcript", position: 0, raw: JSON.stringify(user([{ type: "tool_result", tool_use_id: "t1", content }])) };
    expect(parseLiveLine(line, null, true)[0]?.payload.content).toBe(content);
    expect(parseLiveLine(line)[0]?.payload.truncated).toBe(true);
  });
});

describe("async agent lifecycle", () => {
  it("retains structured async launch metadata", () => {
    const events = parse(user([{ type: "tool_result", tool_use_id: "spawn", content: "Launched" }], {
      toolUseResult: { agentId: "a1", isAsync: true, status: "async_launched", resolvedModel: "opus" },
    }));
    expect(events[0]!.payload.agent_result).toEqual({ id: "a1", async: true, model: "opus" });
  });
  it("reads a metadata handback before excluding unrelated metadata", () => {
    const events = parse(user("report", { isMeta: true, origin: { kind: "peer", from: "a1", name: "general-purpose", handback: true, handbackReportText: "Done" } }));
    expect(events[0]!.payload.agent_lifecycle).toEqual({ id: "a1", state: "idle", isError: false });
    expect(events[0]!.kind).toBe("session_note");
    expect(parse(user("hidden", { isMeta: true }))).toEqual([]);
  });
  it("records completion and failure notifications without displaying them as user input", () => {
    for (const status of ["completed", "failed", "stopped"]) {
      const events = parse(user(`<task-notification><task-id>a1</task-id><status>${status}</status></task-notification>`, { isMeta: true, origin: { kind: "task-notification" } }));
      expect(events[0]!.payload.agent_lifecycle).toEqual({ id: "a1", state: "idle", isError: status === "failed" });
    }
  });
  it("only resumes on a successful result", () => {
    const result = (is_error: boolean) => parse(user([{ type: "tool_result", tool_use_id: "send", content: "sent", is_error }], { toolUseResult: { success: true, resumedAgentId: "a1" } }));
    expect(result(false)[0]!.payload.agent_lifecycle).toEqual({ id: "a1", state: "working", isError: false });
    expect(result(true)[0]!.payload.agent_lifecycle).toBeUndefined();
  });
});
