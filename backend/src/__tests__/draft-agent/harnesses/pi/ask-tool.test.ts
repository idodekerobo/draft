import { describe, expect, it } from "bun:test";
import { createGate, type AskHooks } from "../../../../draft-agent/harnesses/pi/ask-tool";

const card = { requestKind: "question" as const, name: "home_ask", input: {} };

function setup(signal: unknown) {
  const calls: string[] = [];
  const hooks: AskHooks = {
    open: async (c) => void calls.push(`open:${c.toolCallId}`),
    cancel: async (id) => void calls.push(`cancel:${id}`),
    expire: async (id) => void calls.push(`expire:${id}`),
  };
  const api = { callId: "call-1", taskId: 1, readSignal: async () => signal, memo: async (_k: string, v: number) => v, now: () => 0 };
  return { calls, run: () => createGate(hooks)(api as never, {} as never, card) };
}

describe("ask gate", () => {
  it("closes the card when the wait ran out, so it does not stay open", async () => {
    const t = setup({ kind: "timeout" });
    expect(await t.run()).toEqual({ state: "expired" });
    expect(t.calls).toEqual(["expire:call-1"]);
  });

  it("returns an answer without touching the card", async () => {
    const t = setup({ kind: "value", value: { decision: "deny" } });
    expect(await t.run()).toEqual({ state: "answered", decision: "deny" });
    expect(t.calls).toEqual([]);
  });

  it("opens the card and parks on the first pass", async () => {
    const t = setup(undefined);
    expect((await t.run()).state).toBe("park");
    expect(t.calls).toEqual(["open:call-1"]);
  });
});
