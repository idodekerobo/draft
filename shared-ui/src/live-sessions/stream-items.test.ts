import { describe, expect, it } from "bun:test";
import { approvalOutcome, buildStreamItems, delegatedStatus, isMine, openApprovals, toolSummary, type OpenApproval } from "./stream-items";
import type { LiveSessionEvent, LiveSessionEventKind, LiveSessionEventPayload } from "./types";

let seq = 0;
const event = (kind: LiveSessionEventKind, payload: LiveSessionEventPayload): LiveSessionEvent => ({
  seq: ++seq,
  source_id: `s${seq}`,
  kind,
  payload,
  created_at: "2026-10-26T20:00:00.000Z",
});

describe("buildStreamItems", () => {
  it("pairs a tool result with its tool call by id", () => {
    const items = buildStreamItems([
      event("tool_use", { tool_use_id: "t1", name: "Bash", input: { command: "ls -la" } }),
      event("assistant_text", { text: "Looking" }),
      event("tool_result", { tool_use_id: "t1", content: "a.txt", is_error: false }),
    ]);
    expect(items.map((i) => i.type)).toEqual(["tool", "assistant"]);
    expect(items[0]).toMatchObject({ name: "Bash", summary: "ls -la", result: { text: "a.txt", isError: false, truncated: false } });
  });

  it("leaves the result empty until it arrives, and ignores a result with no call", () => {
    const items = buildStreamItems([
      event("tool_use", { tool_use_id: "t1", name: "Read", input: { file_path: "/a/b.ts" } }),
      event("tool_result", { tool_use_id: "nope", content: "x" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "tool", result: null });
  });

  it("keeps the order of turns, thinking and notes", () => {
    const items = buildStreamItems([
      event("user_message", { text: "hi" }),
      event("thinking", { text: "hmm" }),
      event("assistant_text", { text: "hello" }),
      event("session_note", { text: "Conversation compacted" }),
    ]);
    expect(items.map((i) => i.type)).toEqual(["user", "thinking", "assistant", "note"]);
  });

  it("carries the sub-agent id", () => {
    const [host] = buildStreamItems([event("assistant_text", { text: "listing", agent_id: "a1" })]);
    expect(host).toMatchObject({ type: "tool", children: [{ type: "assistant", agentId: "a1" }] });
  });

  it("marks failed and clipped results", () => {
    const [tool] = buildStreamItems([
      event("tool_use", { tool_use_id: "t1", name: "Bash", input: {} }),
      event("tool_result", { tool_use_id: "t1", content: "boom", is_error: true, truncated: true }),
    ]);
    expect(tool).toMatchObject({ result: { isError: true, truncated: true } });
  });
});

describe("messages from other agents", () => {
  const note = (agent_id?: string) =>
    event("session_note", { text: "Message from test-updater", agent_message: { from: "test-updater", type: "idle", text: "Done" }, ...(agent_id ? { agent_id } : {}) });

  it("makes an agent item, apart from a person's message", () => {
    const items = buildStreamItems([event("user_message", { text: "[Idode via Draft #3eb2c942] hi" }), note()]);
    expect(items.map((i) => i.type)).toEqual(["user", "agent_message"]);
    expect(items[1]).toMatchObject({ from: "test-updater", kind: "idle", text: "Done", agentId: null });
  });

  it("nests a team member under its spawn call and drops the lead's first message, which repeats the prompt", () => {
    const items = buildStreamItems([
      event("tool_use", { tool_use_id: "t1", name: "Agent", input: { name: "test-updater", prompt: "Do it" } }),
      event("tool_result", { tool_use_id: "t1", content: "Spawned successfully.\nagent_id: atest-updater-c0a3\nname: test-updater" }),
      event("session_note", { text: "Message from team-lead", agent_id: "atest-updater-c0a3", agent_message: { from: "team-lead", type: "message", text: "Do it" } }),
      event("assistant_text", { text: "On it", agent_id: "atest-updater-c0a3" }),
      event("session_note", { text: "Message from team-lead", agent_id: "atest-updater-c0a3", agent_message: { from: "team-lead", type: "message", text: "Also this" } }),
    ]);
    expect(items).toHaveLength(1);
    expect((items[0] as { children: Array<{ type: string }> }).children.map((c) => c.type)).toEqual(["assistant", "agent_message"]);
  });
});

describe("toolSummary", () => {
  it("prefers the field that says what the tool acts on", () => {
    expect(toolSummary({ command: "bun test", description: "Run tests" })).toBe("bun test");
    expect(toolSummary({ file_path: "/a/b.ts", old_string: "x" })).toBe("/a/b.ts");
    expect(toolSummary({ pattern: "TODO" })).toBe("TODO");
  });

  it("falls back to the first string, and handles clipped or empty input", () => {
    expect(toolSummary({ thing: "value" })).toBe("value");
    expect(toolSummary("raw text\nsecond")).toBe("raw text");
    expect(toolSummary({})).toBe("");
    expect(toolSummary(undefined)).toBe("");
  });

  it("keeps the first line and clips it", () => {
    expect(toolSummary({ command: "echo one\necho two" })).toBe("echo one");
    expect(toolSummary({ command: "x".repeat(300) })).toHaveLength(101);
  });
});

describe("messages sent through Draft", () => {
  it("shows the author and removes the prefix from the text", () => {
    const items = buildStreamItems([
      { seq: 1, source_id: "a", kind: "user_message", payload: { text: "[Priya via Draft] please add tests\nthanks" }, created_at: "" },
      { seq: 2, source_id: "b", kind: "user_message", payload: { text: "[not a prefix] hi" }, created_at: "" },
    ]);
    expect(items[0]).toMatchObject({ type: "user", author: "Priya", text: "please add tests\nthanks" });
    expect(items[1]).toMatchObject({ type: "user", author: null, text: "[not a prefix] hi" });
  });
});

describe("approvals", () => {
  const request = (id: string) => event("permission_request", { requestId: id, name: "Write", input: { file_path: "/a/hello.txt" } });

  it("a request is open until a result with its id arrives", () => {
    const items = buildStreamItems([request("r1"), request("r2"), event("permission_resolved", { requestId: "r1", reason: "decided", decision: "allow", by_name: "Dev" })]);
    expect(items.map((i) => i.type)).toEqual(["approval", "approval"]);
    expect(openApprovals(items).map((a) => a.requestId)).toEqual(["r2"]);
    expect(items[0]).toMatchObject({ tool: "Write", summary: "/a/hello.txt", resolved: { reason: "decided", decision: "allow", byName: "Dev" } });
  });

  it("a request without a kind is a plain approval, and a question or plan keeps its fields", () => {
    const [old, ask, plan] = buildStreamItems([
      request("r1"),
      event("permission_request", {
        requestId: "r2",
        kind: "question",
        name: "AskUserQuestion",
        questions: [{ key: "Pick", question: "Pick", options: [{ label: "A" }], multiSelect: false, isOther: true, isSecret: false }],
      }),
      event("permission_request", { requestId: "r3", kind: "plan", name: "ExitPlanMode", plan: "# Plan" }),
    ]);
    expect(old).toMatchObject({ kind: "approval", questions: [], plan: null });
    expect(ask).toMatchObject({ kind: "question", questions: [{ key: "Pick" }] });
    expect(plan).toMatchObject({ kind: "plan", plan: "# Plan" });
  });

  it("keeps what the decider answered on the resolved request", () => {
    const [item] = buildStreamItems([
      event("permission_request", { requestId: "r1", kind: "question", name: "AskUserQuestion" }),
      event("permission_resolved", { requestId: "r1", reason: "decided", decision: "allow", by_name: "Dev", answers: { Pick: ["A", "B"] } }),
    ]);
    expect(item).toMatchObject({ resolved: { answers: { Pick: ["A", "B"] } } });
    const [plain] = buildStreamItems([request("r2"), event("permission_resolved", { requestId: "r2", reason: "expired" })]);
    expect(plain).toMatchObject({ resolved: { answers: null } });
  });

  it("ignores a result for an unknown request", () => {
    expect(buildStreamItems([event("permission_resolved", { requestId: "zzz", reason: "expired" })])).toEqual([]);
  });

  it("words each way a request can end", () => {
    const outcome = (payload: LiveSessionEventPayload, host: string | null = "Maya's MacBook") => {
      const [item] = buildStreamItems([request("r"), event("permission_resolved", { requestId: "r", ...payload })]);
      return approvalOutcome(item as never, host).replace(/, \d{1,2}:\d{2}.*$/, "");
    };
    expect(outcome({ reason: "decided", decision: "allow", by_name: "Dev" })).toBe("Allowed by Dev");
    expect(outcome({ reason: "decided", decision: "deny", by_name: "Priya" })).toBe("Denied by Priya");
    const [asked] = buildStreamItems([event("permission_request", { requestId: "q", kind: "question", name: "AskUserQuestion", questions: [{ key: "Pick", question: "Pick one?", options: [], multiSelect: false, isOther: true, isSecret: false }] }), event("permission_resolved", { requestId: "q", reason: "decided", decision: "allow", by_name: "Dev" })]);
    expect(approvalOutcome(asked as never, null).replace(/, \d{1,2}:\d{2}.*$/, "")).toBe("Answered by Dev");
    expect(asked).toMatchObject({ summary: "Pick one?" });
    expect(outcome({ reason: "answered_locally" })).toBe("Answered on Maya's MacBook");
    expect(outcome({ reason: "answered_locally" }, null)).toBe("Answered in the terminal");
    expect(outcome({ reason: "expired" })).toBe("Expired");
    expect(outcome({ reason: "cancelled" })).toBe("Cancelled");
    expect(outcome({ reason: "hook_gone" })).toBe("Moved to the terminal");
  });
});

describe("isMine", () => {
  const viewer = { id: "u1", name: "Maya", isOwner: true };
  const turn = (over: { author?: string | null; authorUserId?: string | null }) =>
    buildStreamItems([{ ...event("user_message", { text: over.author ? `[${over.author} via Draft] hi` : "hi" }), author_user_id: over.authorUserId ?? null }])[0] as Extract<ReturnType<typeof buildStreamItems>[number], { type: "user" }>;

  it("trusts the author's user id over the name", () => {
    expect(isMine(turn({ author: "Maya", authorUserId: "u2" }), viewer)).toBe(false);
    expect(isMine(turn({ author: "Someone", authorUserId: "u1" }), viewer)).toBe(true);
  });

  it("falls back to the name when no id is known", () => {
    expect(isMine(turn({ author: "Maya" }), viewer)).toBe(true);
    expect(isMine(turn({ author: "Priya" }), viewer)).toBe(false);
  });

  it("treats a turn typed in the terminal as the owner's", () => {
    expect(isMine(turn({}), viewer)).toBe(true);
    expect(isMine(turn({}), { ...viewer, isOwner: false })).toBe(false);
  });

  it("uses the input's own flag for a message still waiting", () => {
    const pending = (mine: boolean) => ({ type: "pending" as const, key: "k", author: "x", ownerName: "o", hostWait: false as const, input: { mine } as never });
    expect(isMine(pending(true), viewer)).toBe(true);
    expect(isMine(pending(false), viewer)).toBe(false);
  });

  it("words a plan's outcome by what was chosen", () => {
    const at = "2026-10-27T10:00:00Z";
    const events = (resolved: Record<string, unknown>): LiveSessionEvent[] => [
      { seq: 1, source_id: "a", kind: "permission_request", payload: { requestId: "p1", kind: "plan", name: "ExitPlanMode", plan: "# P", permissionMode: "plan" }, created_at: at },
      { seq: 2, source_id: "b", kind: "permission_resolved", payload: { requestId: "p1", reason: "decided", by_name: "Dev", ...resolved }, created_at: at },
    ];
    const outcome = (resolved: Record<string, unknown>) => {
      const item = buildStreamItems(events(resolved)).find((i) => i.type === "approval") as OpenApproval;
      return approvalOutcome(item, null);
    };
    expect(outcome({ decision: "allow", permissionMode: "auto" })).toMatch(/^Approved by Dev, auto mode, /);
    expect(outcome({ decision: "allow", permissionMode: "default" })).toMatch(/^Approved by Dev, manual edits, /);
    expect(outcome({ decision: "deny", message: "2 steps" })).toMatch(/^Dev asked for changes, /);
  });

  describe("an early copy of a message that ends in a request", () => {
    const at = "2026-10-27T10:00:00Z";
    const ev = (seq: number, kind: LiveSessionEventKind, payload: LiveSessionEventPayload): LiveSessionEvent => ({ seq, source_id: `s${seq}`, kind, payload, created_at: at });
    const texts = (events: LiveSessionEvent[]) => buildStreamItems(events).filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text);

    it("shows once: the transcript's copy is dropped, even when its Markdown differs", () => {
      const events = [
        ev(1, "assistant_text", { text: "I will run **the tests** now, then report.", preview: true }),
        ev(2, "permission_request", { requestId: "r1", kind: "approval", name: "Bash" }),
        ev(3, "permission_resolved", { requestId: "r1", reason: "decided", decision: "allow" }),
        ev(4, "assistant_text", { text: "I will run the tests now, then report." }),
        ev(5, "assistant_text", { text: "All green." }),
      ];
      expect(texts(events)).toEqual(["I will run **the tests** now, then report.", "All green."]);
    });

    it("shows the early copy alone while the request is open, and the transcript's copy alone when there is none", () => {
      expect(texts([ev(1, "assistant_text", { text: "Which one?", preview: true })])).toEqual(["Which one?"]);
      expect(texts([ev(1, "assistant_text", { text: "Which one?" })])).toEqual(["Which one?"]);
    });

    it("drops one copy per early copy, so a message said twice still shows twice", () => {
      const events = [
        ev(1, "assistant_text", { text: "Ready?", preview: true }),
        ev(2, "assistant_text", { text: "Ready?" }),
        ev(3, "assistant_text", { text: "Ready?" }),
      ];
      expect(texts(events)).toEqual(["Ready?", "Ready?"]);
    });

    it("matches long messages by their first 60 letters, and forgets early copies at the next person's message", () => {
      const long = "Here is a long explanation of the choice you are about to make and why it matters to us";
      expect(texts([ev(1, "assistant_text", { text: long, preview: true }), ev(2, "assistant_text", { text: `${long} and more text that was added.` })])).toEqual([long]);
      expect(texts([ev(1, "assistant_text", { text: "Ready?", preview: true }), ev(2, "user_message", { text: "[Dev via Draft] go" }), ev(3, "assistant_text", { text: "Ready?" })])).toEqual(["Ready?", "Ready?"]);
    });
  });
});

describe("files in a user turn", () => {
  const files = [{ id: "f1", name: "shot.png", mime: "image/png", size_bytes: 10 }];

  it("keeps the files of a message sent through Draft, and hides the host's path lines", () => {
    const [item] = buildStreamItems([{ ...event("user_message", { text: "[Priya via Draft #abcd1234] look at this\n\n[Attached: /Users/me/.draft/host/attachments/s/f1/shot.png]" }), attachments: files }]);
    expect(item).toMatchObject({ type: "user", author: "Priya", text: "look at this", attachments: files });
  });

  it("shows a message that is only files with no text", () => {
    const [item] = buildStreamItems([{ ...event("user_message", { text: "[Priya via Draft #abcd1234]\n\n[Attached: /a/f1/shot.png]" }), attachments: files }]);
    expect(item).toMatchObject({ type: "user", text: "", attachments: files });
  });

  it("has no files for a turn typed in the terminal, and does not touch its text", () => {
    const [item] = buildStreamItems([event("user_message", { text: "see [Attached: x]" })]);
    expect(item).toMatchObject({ type: "user", text: "see [Attached: x]", attachments: [] });
  });
});

describe("a session an agent started", () => {
  const start = () => [
    event("tool_use", { tool_use_id: "d1", name: "sessions_start", input: { task: "List the TODOs in the repo\nthen group them", request_id: "r" } }),
    event("tool_result", { tool_use_id: "d1", content: JSON.stringify({ session_id: "child-1", url: "https://app.test/sessions/child-1", status: "starting" }), is_error: false }),
  ];
  const result = (outcome: string, extra: Partial<LiveSessionEvent> = {}): LiveSessionEvent => ({
    ...event("user_message", { text: `[Result from session "List the TODOs" (id child-1) — ${outcome}] Found 4.\nOpen: https://app.test/sessions/child-1` }),
    source: { type: "watch_result", childSessionId: "child-1" },
    ...extra,
  });

  it("reads where the session is from the start result, and names it after the task", () => {
    const [tool] = buildStreamItems(start());
    expect(tool).toMatchObject({ type: "tool", delegated: { sessionId: "child-1", title: "List the TODOs in the repo", url: "https://app.test/sessions/child-1" } });
  });

  it("has no child row for a failed start or an unrelated tool", () => {
    const failed = buildStreamItems([event("tool_use", { tool_use_id: "d2", name: "sessions_start", input: {} }), event("tool_result", { tool_use_id: "d2", content: "Refused (too_deep)", is_error: true })]);
    expect((failed[0] as { delegated?: unknown }).delegated).toBeUndefined();
    const other = buildStreamItems([event("tool_use", { tool_use_id: "d3", name: "context_read", input: {} }), event("tool_result", { tool_use_id: "d3", content: "{\"session_id\":\"x\"}", is_error: false })]);
    expect((other[0] as { delegated?: unknown }).delegated).toBeUndefined();
  });

  it("is running until its result arrives, then finished or failed", () => {
    expect(delegatedStatus(buildStreamItems(start()), "child-1")).toBe("running");
    expect(delegatedStatus(buildStreamItems([...start(), result("completed")]), "child-1")).toBe("finished");
    expect(delegatedStatus(buildStreamItems([...start(), result("failed to start")]), "child-1")).toBe("failed");
    expect(delegatedStatus(buildStreamItems([...start(), result("interrupted")]), "child-1")).toBe("failed");
  });

  it("reads a result written before the id was part of the header", () => {
    const old: LiveSessionEvent = { ...event("user_message", { text: '[Result from session "List the TODOs" — completed] Found 4.' }), source: { type: "watch_result", childSessionId: "child-1" } };
    expect(delegatedStatus(buildStreamItems([...start(), old]), "child-1")).toBe("finished");
  });

  it("says waiting for a running session that has an open approval", () => {
    expect(delegatedStatus(buildStreamItems(start()), "child-1", new Set(["child-1"]))).toBe("waiting");
  });

  it("keeps where a Draft-written message came from", () => {
    const [item] = buildStreamItems([result("completed")]);
    expect(item).toMatchObject({ type: "user", source: { type: "watch_result", childSessionId: "child-1" } });
  });
});

describe("a question saved without keys or choices", () => {
  it("still gets a card that can be answered: a key, no choices and a place to type", () => {
    const [item] = buildStreamItems([
      event("permission_request", { requestId: "q1", kind: "question", name: "home_ask", questions: [{ question: "Which repo?" } as never] }),
    ]);
    expect(item).toMatchObject({ type: "approval", kind: "question", questions: [{ key: "q0", question: "Which repo?", options: [], multiSelect: false, isOther: true, isSecret: false }] });
  });

  it("keeps the choices and the single-answer setting of a full question", () => {
    const [item] = buildStreamItems([
      event("permission_request", { requestId: "q2", kind: "question", name: "AskUserQuestion", questions: [{ key: "k", question: "Go?", options: [{ label: "Yes" }], multiSelect: true, isOther: false, isSecret: true }] }),
    ]);
    expect(item).toMatchObject({ questions: [{ key: "k", options: [{ label: "Yes" }], multiSelect: true, isOther: false, isSecret: true }] });
  });
});
