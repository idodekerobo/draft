import { describe, expect, it } from "bun:test";
import { ApprovalBroker, questionsFromInput, summarizeToolInput, type HostEvent } from "../../host/approvals";
import { SessionExpiredError } from "../../host/services";

function setup(options: { failPost?: boolean; pane?: boolean; expireMs?: number; oneAtATime?: boolean; unattended?: boolean } = {}) {
  const events: HostEvent[] = [];
  const open = new Set<string>();
  const pane = { blocked: options.pane ?? false };
  let n = 0;
  const broker = new ApprovalBroker({
    postEvents: async (batch) => {
      if (options.failPost) throw new Error("offline");
      events.push(...batch);
    },
    paneBlocked: async () => pane.blocked,
    newId: () => `r${++n}`,
    onOpen: (id) => open.add(id),
    onClose: (id) => open.delete(id),
    expireMs: options.expireMs,
    oneAtATime: options.oneAtATime,
    retryMs: 1,
    unattended: options.unattended,
  });
  return { broker, events, open, pane };
}

const bash = { tool_name: "Bash", tool_input: { command: "ls" } };
const tick = () => new Promise((done) => setTimeout(done, 0));

describe("ApprovalBroker", () => {
  it("posts the request, holds it, and answers allow with the decider recorded", async () => {
    const { broker, events, open } = setup();
    const held = broker.hold(bash, new AbortController().signal);
    await tick();
    expect(events[0]).toMatchObject({ sourceId: "perm:r1", kind: "permission_request", payload: { requestId: "r1", name: "Bash", input: { command: "ls" } } });
    expect([...open]).toEqual(["r1"]);

    expect(broker.decide("r1", "allow", { userId: "u1", name: "Dev" })).toBe(true);
    expect(await held).toEqual({ behavior: "allow" });
    expect(events[1]).toMatchObject({ sourceId: "permres:r1", kind: "permission_resolved", payload: { reason: "decided", decision: "allow", by_name: "Dev" } });
    expect(open.size).toBe(0);
  });

  it("answers deny with a message that names the decider", async () => {
    const { broker } = setup();
    const held = broker.hold(bash, new AbortController().signal);
    await tick();
    broker.decide("r1", "deny", { userId: "u1", name: "Dev" });
    expect(await held).toEqual({ behavior: "deny", message: "Denied by Dev in Draft." });
  });

  it("the second decision for a request changes nothing", async () => {
    const { broker } = setup();
    const held = broker.hold(bash, new AbortController().signal);
    await tick();
    expect(broker.decide("r1", "allow", { userId: "u1", name: "Dev" })).toBe(true);
    expect(broker.decide("r1", "deny", { userId: "u2", name: "Priya" })).toBe(false);
    expect(await held).toEqual({ behavior: "allow" });
    expect(broker.decide("nope", "allow", { userId: "u1", name: "Dev" })).toBe(false);
  });

  it("an answer in the terminal ends the hook: resolved as answered_locally", async () => {
    const { broker, events } = setup({ pane: false });
    const controller = new AbortController();
    const held = broker.hold(bash, controller.signal);
    await tick();
    controller.abort();
    expect(await held).toBeNull();
    expect(events[1]!.payload).toMatchObject({ reason: "answered_locally" });
  });

  it("the dialog leaving the pane means the owner answered in the terminal", async () => {
    const { broker, events, open, pane: state } = setup({ pane: true });
    const held = broker.hold(bash, new AbortController().signal);
    await tick();
    await broker.watchPane();
    state.blocked = false;
    await broker.watchPane();
    expect(open.size).toBe(1);
    await broker.watchPane();
    expect(await held).toBeNull();
    expect(events[1]!.payload).toMatchObject({ reason: "answered_locally" });
    expect(open.size).toBe(0);
  });

  it("a request is not closed before its dialog was seen, or on one missed check", async () => {
    const { broker, open, pane: state } = setup();
    const held = broker.hold(bash, new AbortController().signal);
    await tick();
    for (let i = 0; i < 4; i++) await broker.watchPane();
    expect(open.size).toBe(1);
    state.blocked = true;
    await broker.watchPane();
    state.blocked = false;
    await broker.watchPane();
    state.blocked = true;
    await broker.watchPane();
    state.blocked = false;
    await broker.watchPane();
    expect(open.size).toBe(1);
    broker.decide("r1", "allow", { userId: "u", name: "Dev" });
    await held;
  });

  it("a new request closes the held one as answered in the terminal when Claude asks one at a time", async () => {
    const { broker, events, open, pane } = setup({ oneAtATime: true, pane: true });
    const plan = broker.hold({ tool_name: "ExitPlanMode", tool_input: { plan: "# p" } }, new AbortController().signal);
    await tick();
    const write = broker.hold({ tool_name: "Write", tool_input: { file_path: "/a" } }, new AbortController().signal);
    await tick();
    expect(await plan).toBeNull();
    expect(events.filter((e) => e.kind === "permission_resolved")).toEqual([
      expect.objectContaining({ sourceId: "permres:r1", payload: { requestId: "r1", reason: "answered_locally" } }),
    ]);
    expect([...open]).toEqual(["r2"]);
    broker.decide("r2", "allow", { userId: "u1", name: "Dev" });
    expect(await write).toEqual({ behavior: "allow" });
    expect(pane.blocked).toBe(true);
  });

  it("holds several requests at once when the harness can ask in parallel", async () => {
    const { broker, open } = setup();
    void broker.hold(bash, new AbortController().signal);
    void broker.hold(bash, new AbortController().signal);
    await tick();
    expect([...open].sort()).toEqual(["r1", "r2"]);
  });

  it("a hook that ends while the pane still asks is hook_gone", async () => {
    const { broker, events } = setup({ pane: true });
    const controller = new AbortController();
    const held = broker.hold(bash, controller.signal);
    await tick();
    controller.abort();
    await held;
    expect(events[1]!.payload).toMatchObject({ reason: "hook_gone" });
  });

  it("an unanswered request expires and leaves the dialog to Claude", async () => {
    const { broker, events } = setup({ expireMs: 5 });
    expect(await broker.hold(bash, new AbortController().signal)).toBeNull();
    expect(events[1]!.payload).toMatchObject({ reason: "expired" });
  });

  describe("nobody can see the pane", () => {
    const question = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Go?", options: ["Yes"] }] } };

    it("hands an unanswered question back to Claude", async () => {
      const { broker, events } = setup({ unattended: true, expireMs: 5 });
      expect(await broker.hold(question, new AbortController().signal)).toEqual({ behavior: "deny", message: "No one answered in time. Ask the question as normal text in the chat and end your turn." });
      expect(events[1]!.payload).toMatchObject({ reason: "expired" });
    });

    it("leaves an expired tool request and plan undecided", async () => {
      const { broker } = setup({ unattended: true, expireMs: 5 });
      expect(await broker.hold(bash, new AbortController().signal)).toBeNull();
      expect(await broker.hold({ tool_name: "ExitPlanMode", tool_input: { plan: "p" } }, new AbortController().signal)).toBeNull();
    });

    it("leaves an expired question to the dialog when someone can see the pane", async () => {
      const { broker } = setup({ expireMs: 5 });
      expect(await broker.hold(question, new AbortController().signal)).toBeNull();
    });
  });

  describe("posting the request", () => {
    function flaky(failures: number, error: Error = new Error("offline")) {
      const posted: HostEvent[] = [];
      const state = { tries: 0 };
      const broker = new ApprovalBroker({
        postEvents: async (batch) => {
          if (batch[0]!.kind === "permission_request" && ++state.tries <= failures) throw error;
          posted.push(...batch);
        },
        paneBlocked: async () => true,
        newId: () => "r1",
        onOpen: () => {},
        onClose: () => {},
        expireMs: 5,
        retryMs: 1,
      });
      return { broker, posted, state };
    }

    it("tries again until the card posts", async () => {
      const { broker, posted, state } = flaky(4);
      await broker.hold(bash, new AbortController().signal);
      expect(state.tries).toBe(5);
      expect(posted.map((e) => e.sourceId)).toEqual(["perm:r1", "permres:r1"]);
    });

    it("gives up after five tries and leaves the dialog to Claude", async () => {
      const { broker, posted, state } = flaky(5);
      expect(await broker.hold(bash, new AbortController().signal)).toBeNull();
      expect(state.tries).toBe(5);
      expect(posted).toEqual([]);
    });

    it("does not retry a dead login", async () => {
      const { broker, state } = flaky(5, new SessionExpiredError());
      expect(await broker.hold(bash, new AbortController().signal)).toBeNull();
      expect(state.tries).toBe(1);
    });

    it("stops when the hook ends during a wait", async () => {
      const { broker, state } = flaky(5);
      const controller = new AbortController();
      const held = broker.hold(bash, controller.signal);
      controller.abort();
      expect(await held).toBeNull();
      expect(state.tries).toBe(1);
    });
  });

  it("keeps a request open for the next start when its result cannot be posted", async () => {
    const posted: HostEvent[] = [];
    const open = new Set<string>();
    let failResolved = true;
    const broker = new ApprovalBroker({
      postEvents: async (batch) => {
        if (batch[0]!.kind === "permission_resolved" && failResolved) throw new Error("offline");
        posted.push(...batch);
      },
      paneBlocked: async () => false,
      newId: () => "r1",
      onOpen: (id) => open.add(id),
      onClose: (id) => open.delete(id),
      retryMs: 1,
    });
    const held = broker.hold(bash, new AbortController().signal);
    await tick();
    broker.decide("r1", "allow", { userId: "u1", name: "Dev" });
    expect(await held).toEqual({ behavior: "allow" });
    expect(posted.some((e) => e.kind === "permission_resolved")).toBe(false);
    expect([...open]).toEqual(["r1"]);

    failResolved = false;
    await broker.closeOnServer("r1", { requestId: "r1", reason: "hook_gone" });
    expect(posted.at(-1)).toMatchObject({ sourceId: "permres:r1", kind: "permission_resolved" });
    expect(open.size).toBe(0);
  });

  it("retries a result that fails to post once, then closes the request", async () => {
    const posted: HostEvent[] = [];
    let failures = 1;
    const open = new Set<string>();
    const broker = new ApprovalBroker({
      postEvents: async (batch) => {
        if (batch[0]!.kind === "permission_resolved" && failures-- > 0) throw new Error("blip");
        posted.push(...batch);
      },
      paneBlocked: async () => false,
      newId: () => "r1",
      onOpen: (id) => open.add(id),
      onClose: (id) => open.delete(id),
      retryMs: 1,
    });
    const held = broker.hold(bash, new AbortController().signal);
    await tick();
    broker.decide("r1", "deny", { userId: "u1", name: "Dev" });
    await held;
    expect(posted.filter((e) => e.kind === "permission_resolved")).toHaveLength(1);
    expect(open.size).toBe(0);
  });

  it("falls back to the dialog when the request cannot be posted", async () => {
    const { broker, open } = setup({ failPost: true });
    expect(await broker.hold(bash, new AbortController().signal)).toBeNull();
    expect(open.size).toBe(0);
  });

  it("leaves a hook call with no tool name to Claude's own dialog", async () => {
    const { broker, events } = setup();
    expect(await broker.hold({ tool_input: {} }, new AbortController().signal)).toBeNull();
    expect(events).toEqual([]);
  });

  it("closes a request an earlier run left open", async () => {
    const { broker, events, open } = setup();
    open.add("old");
    await broker.closeOnServer("old", { requestId: "old", reason: "hook_gone" });
    expect(events[0]).toMatchObject({ sourceId: "permres:old", kind: "permission_resolved" });
    expect(open.size).toBe(0);
  });
});

describe("plan approval", () => {
  const plan = { tool_name: "ExitPlanMode", permission_mode: "plan", tool_input: { plan: "# Plan\n1. x", planFilePath: "/p.md" } };

  it("posts the plan in full with the session's current mode", async () => {
    const { broker, events } = setup();
    void broker.hold({ ...plan, tool_input: { plan: "x".repeat(9000) } }, new AbortController().signal);
    await tick();
    expect(events[0]!.payload).toMatchObject({ kind: "plan", permissionMode: "plan" });
    expect((events[0]!.payload as { plan: string }).plan).toHaveLength(9000);
  });

  it("approves with the plan's own input, and switches the session mode when asked", async () => {
    for (const mode of ["auto", "default"] as const) {
      const { broker } = setup();
      const held = broker.hold(plan, new AbortController().signal);
      await tick();
      broker.decide("r1", "allow", { userId: "u1", name: "Dev" }, { permissionMode: mode });
      expect(await held).toEqual({ behavior: "allow", updatedInput: plan.tool_input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] });
    }
  });

  it("approves without touching the mode when none is chosen", async () => {
    const { broker } = setup();
    const held = broker.hold(plan, new AbortController().signal);
    await tick();
    broker.decide("r1", "allow", { userId: "u1", name: "Dev" });
    expect(await held).toEqual({ behavior: "allow", updatedInput: plan.tool_input });
  });

  it("sends the feedback to Claude as what to change", async () => {
    const { broker } = setup();
    const held = broker.hold(plan, new AbortController().signal);
    await tick();
    broker.decide("r1", "deny", { userId: "u1", name: "Dev" }, { message: "make it 2 steps" });
    expect(await held).toEqual({ behavior: "deny", message: "Dev did not approve the plan. Change it as they ask: make it 2 steps" });
  });
});

describe("answers by position", () => {
  const long = "Q".repeat(1341);
  const ask = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: long, header: "H", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }, { question: "Size", multiSelect: true, options: [{ label: "S", description: "s" }, { label: "L", description: "l" }] }] } };

  it("maps answers keyed by position to the question text Claude expects, even for a very long question", async () => {
    const { broker } = setup();
    const held = broker.hold(ask, new AbortController().signal);
    await tick();
    broker.decide("r1", "allow", { userId: "u1", name: "Dev" }, { answers: { "0": "typed", "1": ["S", "L"] } });
    expect(await held).toEqual({ behavior: "allow", updatedInput: { ...ask.tool_input, answers: { [long]: "typed", Size: ["S", "L"] } } });
  });

  it("drops an answer of the wrong type, and one for a question that was not asked", async () => {
    const { broker } = setup();
    const held = broker.hold(ask, new AbortController().signal);
    await tick();
    broker.decide("r1", "allow", { userId: "u1", name: "Dev" }, { answers: { "0": "A", "1": 3, extra: "x" } as never });
    expect(await held).toMatchObject({ updatedInput: { answers: { [long]: "A" } } });
  });

  it("still takes answers keyed by question text from an older client", async () => {
    const { broker } = setup();
    const held = broker.hold(ask, new AbortController().signal);
    await tick();
    broker.decide("r1", "allow", { userId: "u1", name: "Dev" }, { answers: { Size: ["L"], [long]: "A" } });
    expect(await held).toMatchObject({ updatedInput: { answers: { [long]: "A", Size: ["L"] } } });
  });
});

describe("summarizeToolInput", () => {
  it("keeps a small input and cuts a large one", () => {
    expect(summarizeToolInput({ a: 1 })).toEqual({ input: { a: 1 }, input_truncated: false });
    const big = summarizeToolInput({ text: "x".repeat(9000) });
    expect(big.input_truncated).toBe(true);
    expect((big.input as string).length).toBe(4000);
  });

  describe("questions", () => {
    const ask = {
      tool_name: "AskUserQuestion",
      tool_input: {
        questions: [
          { question: "Pick colors", header: "Color", multiSelect: true, options: [{ label: "Red", description: "warm" }, { label: "Blue" }] },
          { question: "Pick a size", options: [{ label: "S" }, { label: "L" }] },
        ],
      },
    };

    it("posts the question as a request of kind question, with the questions in a plain shape", async () => {
      const { broker, events } = setup();
      void broker.hold(ask, new AbortController().signal);
      await tick();
      const payload = events[0]!.payload as { kind: string; questions: Array<{ key: string; multiSelect: boolean; options: unknown[] }> };
      expect(payload.kind).toBe("question");
      expect(payload.questions.map((q) => [q.key, q.multiSelect, q.options.length])).toEqual([["Pick colors", true, 2], ["Pick a size", false, 2]]);
    });

    it("answers allow with the answers merged into the original input", async () => {
      const { broker, events } = setup();
      const held = broker.hold(ask, new AbortController().signal);
      await tick();
      broker.decide("r1", "allow", { userId: "u1", name: "Dev" }, { answers: { "Pick colors": ["Red", "Blue"], "Pick a size": "Huge (typed)", "Not asked": "x" } });
      expect(await held).toEqual({
        behavior: "allow",
        updatedInput: { ...ask.tool_input, answers: { "Pick colors": ["Red", "Blue"], "Pick a size": "Huge (typed)" } },
      });
      expect(events[1]!.payload).toMatchObject({ reason: "decided", answers: { "Pick a size": "Huge (typed)" } });
    });

    it("allow without answers leaves Claude to ask in the pane", async () => {
      const { broker } = setup();
      const held = broker.hold(ask, new AbortController().signal);
      await tick();
      broker.decide("r1", "allow", { userId: "u1", name: "Dev" });
      expect(await held).toEqual({ behavior: "allow" });
    });

    it("keeps an option's preview and cuts a long one", () => {
      const [question] = questionsFromInput({ questions: [{ question: "Layout?", options: [{ label: "A", preview: "[ a ]" }, { label: "B", preview: "x".repeat(5000) }, { label: "C", preview: 3 }] }] });
      expect(question!.options[0]).toEqual({ label: "A", preview: "[ a ]" });
      expect(question!.options[1]!.preview).toHaveLength(4000);
      expect(question!.options[2]).toEqual({ label: "C" });
    });

    it("drops malformed questions", () => {
      expect(questionsFromInput({ questions: [{ question: "", options: [] }, { question: "Q", options: [] }, { question: "Ok", options: ["A", { label: "" }] }] })).toEqual([
        { key: "Ok", question: "Ok", options: [{ label: "A" }], multiSelect: false, isOther: true, isSecret: false },
      ]);
      expect(questionsFromInput(null)).toEqual([]);
    });
  });

  describe("plans and reasons", () => {
    const plan = { tool_name: "ExitPlanMode", tool_input: { plan: "# Plan\n" + "x".repeat(9000), planFilePath: "/p.md" } };

    it("keeps the whole plan and answers allow with the original input, or Claude asks again in the pane", async () => {
      const { broker, events } = setup();
      const held = broker.hold(plan, new AbortController().signal);
      await tick();
      const payload = events[0]!.payload as { kind: string; plan: string };
      expect(payload.kind).toBe("plan");
      expect(payload.plan.length).toBe(plan.tool_input.plan.length);
      broker.decide("r1", "allow", { userId: "u1", name: "Dev" });
      expect(await held).toEqual({ behavior: "allow", updatedInput: plan.tool_input });
    });

    it("a deny reason reaches the message, with the decider named", async () => {
      const { broker, events } = setup();
      const held = broker.hold(plan, new AbortController().signal);
      await tick();
      broker.decide("r1", "deny", { userId: "u1", name: "Dev" }, { message: "  make it two steps  " });
      expect(await held).toEqual({ behavior: "deny", message: "Dev did not approve the plan. Change it as they ask: make it two steps" });
      expect(events[1]!.payload).toMatchObject({ message: "make it two steps" });
    });

    it("a plain approval still carries kind approval and no extra fields", async () => {
      const { broker, events } = setup();
      void broker.hold(bash, new AbortController().signal);
      await tick();
      expect(events[0]!.payload).toMatchObject({ kind: "approval", name: "Bash" });
      expect(events[0]!.payload).not.toHaveProperty("questions");
    });
  });
});
