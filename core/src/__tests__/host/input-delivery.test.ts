import { describe, expect, it } from "bun:test";
import { InputDelivery, safePasteText, type DeliveryDeps, type PendingInput } from "../../host/input-delivery";

const RULE = "─".repeat(100);
const READY = `${RULE}\n❯ \u001b[2mTry "fix"\u001b[0m\n${RULE}\n  ⏸ manual mode on\n`;
const TYPING = `${RULE}\n❯ half a thought\n${RULE}\n  ⏸ manual mode on\n`;
const PERMISSION = " Do you want to create a.txt?\n ❯ 1. Yes\n   3. No\n Esc to cancel · Tab to amend\n";

function setup(options: { pane?: string[]; pending?: PendingInput[]; render?: DeliveryDeps["render"]; turnRunning?: boolean } = {}) {
  let running = options.turnRunning ?? false;
  const log: string[] = [];
  const screens = [...(options.pane ?? [READY])];
  let pending = options.pending ?? [];
  const states = new Map(pending.map((p) => [p.id, p.state as string]));
  const failAt: { paste?: boolean; enter?: boolean } = {};

  const deps: DeliveryDeps = {
    setState: async (id, from, to, reason) => {
      if (!from.includes(states.get(id) as never)) return false;
      states.set(id, to);
      log.push(`${id}:${to}${reason ? `(${reason})` : ""}`);
      return true;
    },
    turnRunning: async () => running,
    capture: async () => (screens.length > 1 ? screens.shift()! : screens[0]!),
    paste: async (text) => {
      if (failAt.paste) throw new Error("no pane");
      log.push(`paste:${JSON.stringify(text)}`);
    },
    pressEnter: async () => {
      if (failAt.enter) throw new Error("pane died");
      log.push("enter");
    },
    sleep: async () => {},
    ...(options.render ? { render: options.render } : {}),
  };
  const delivery = new InputDelivery(deps);
  const current = () => pending.filter((p) => ["queued", "delivering"].includes(states.get(p.id)!)).map((p) => ({ ...p, state: states.get(p.id) as "queued" | "delivering" }));
  return { tick: () => delivery.tick(current()), log, states, failAt, endTurn: () => { running = false; }, setPane: (...s: string[]) => screens.splice(0, screens.length, ...s) };
}

const input = (id: string, text = id, state: "queued" | "delivering" = "queued"): PendingInput => ({ id, kind: "message", state, delivered_text: `[Dev via Draft] ${text}` });

describe("InputDelivery and a running turn", () => {
  const result = (id: string): PendingInput => ({ ...input(id), payload: { steer: false } });

  it("holds a message that must not join a running turn, and sends it once the turn is over", async () => {
    const t = setup({ pending: [result("w")], turnRunning: true });
    await t.tick();
    expect(t.log).toEqual(["w:queued(turn_running)"]);
    t.endTurn();
    await t.tick();
    expect(t.log).toContain("w:delivering");
  });

  it("does not hold a person's message, or one that asks to steer, while a turn runs", async () => {
    const t = setup({ pane: [READY, READY], pending: [input("a"), { ...input("b"), payload: { steer: true } }], turnRunning: true });
    await t.tick();
    expect(t.log.filter((l) => l.endsWith(":delivering"))).toEqual(["a:delivering", "b:delivering"]);
  });
});

describe("InputDelivery", () => {
  it("pastes into a ready pane, presses Enter and leaves the input delivering", async () => {
    const t = setup({ pane: [READY, TYPING, READY], pending: [input("a", "run tests")] });
    await t.tick();
    expect(t.log).toEqual(["a:delivering", 'paste:"[Dev via Draft] run tests"', "enter"]);
    expect(t.states.get("a")).toBe("delivering");
  });

  it("delivers the oldest input first and goes on to the next one in the same pass", async () => {
    const t = setup({ pane: [READY, READY], pending: [input("a"), input("b")] });
    await t.tick();
    expect(t.log.filter((l) => l.endsWith(":delivering"))).toEqual(["a:delivering", "b:delivering"]);
    expect(t.log.indexOf("a:delivering")).toBeLessThan(t.log.indexOf("b:delivering"));
  });

  it("keeps the second input queued when the pane is not ready after the first", async () => {
    const t = setup({ pane: [READY, READY, TYPING], pending: [input("a"), input("b")] });
    await t.tick();
    expect(t.log).toEqual(["a:delivering", 'paste:"[Dev via Draft] a"', "enter", "b:queued(composer_busy)"]);
    expect(t.states.get("b")).toBe("queued");
  });

  it("claims an input once when the same stale list is passed again", async () => {
    const calls: string[] = [];
    const delivery = new InputDelivery({
      setState: async (id, _from, to) => {
        calls.push(`${id}:${to}`);
        return true;
      },
      capture: async () => READY,
      paste: async () => {},
      pressEnter: async () => {},
      sleep: async () => {},
    });
    const stale = [input("a")];
    await delivery.tick(stale);
    await delivery.tick(stale);
    expect(calls).toEqual(["a:delivering"]);
  });

  it("keeps the input queued while a permission prompt is open and says why once", async () => {
    const t = setup({ pane: [PERMISSION], pending: [input("a")] });
    await t.tick();
    await t.tick();
    expect(t.log).toEqual(["a:queued(permission_prompt)"]);
    expect(t.states.get("a")).toBe("queued");
  });

  it("waits while the owner has text in the composer and never clears it", async () => {
    const t = setup({ pane: [TYPING], pending: [input("a")] });
    await t.tick();
    expect(t.log).toEqual(["a:queued(composer_busy)"]);
    t.setPane(READY);
    await t.tick();
    expect(t.log.slice(1)).toEqual(["a:delivering", 'paste:"[Dev via Draft] a"', "enter"]);
  });

  it("a crash before the paste fails the input", async () => {
    const t = setup({ pending: [input("a")] });
    t.failAt.paste = true;
    await t.tick();
    expect(t.log).toEqual(["a:delivering", "a:failed(pane_unavailable)"]);
  });

  it("a crash after the paste leaves the outcome uncertain", async () => {
    const t = setup({ pending: [input("a")] });
    t.failAt.enter = true;
    await t.tick();
    expect(t.log).toEqual(["a:delivering", 'paste:"[Dev via Draft] a"', "a:uncertain(delivery_interrupted)"]);
  });

  it("does not press Enter twice when submission remains uncertain", async () => {
    const t = setup({ pane: [READY, TYPING], pending: [input("a")] });
    await t.tick();
    expect(t.log.filter((l) => l === "enter").length).toBe(1);
    expect(t.states.get("a")).toBe("uncertain");
  });

  it("after a restart a delivering input becomes uncertain and is not typed again", async () => {
    const t = setup({ pending: [input("a", "old", "delivering"), input("b", "new")] });
    await t.tick();
    expect(t.states.get("a")).toBe("uncertain");
    expect(t.log.some((l) => l.includes("old"))).toBe(false);
    expect(t.log).toContain('paste:"[Dev via Draft] new"');
  });

  it("recovers once, so a delivering input from this run is left alone", async () => {
    const t = setup({ pane: [READY, READY], pending: [input("a")] });
    await t.tick();
    t.setPane(TYPING);
    await t.tick();
    expect(t.states.get("a")).toBe("delivering");
  });

  it("sends multi-line text as it is", async () => {
    const t = setup({ pending: [input("a", "line one\n\nline two")] });
    await t.tick();
    expect(t.log[1]).toBe('paste:"[Dev via Draft] line one\\n\\nline two"');
  });

  it("does nothing when nothing is queued", async () => {
    const t = setup();
    await t.tick();
    expect(t.log).toEqual([]);
  });
});

describe("safePasteText", () => {
  it("keeps the full end of an accepted 200k plan", async () => {
    const plan = "a".repeat(199_984) + "END_OF_PLAN";
    expect(safePasteText(plan)).toBe(plan);
    const t = setup({ pane: [READY, READY], pending: [input("long", plan)] });
    await t.tick();
    expect(t.log).toContain(`paste:${JSON.stringify(`[Dev via Draft] ${plan}`)}`);
    expect(t.log.filter((entry) => entry === "enter")).toHaveLength(1);
  });
  it("removes escape sequences that could end a bracketed paste", () => {
    expect(safePasteText("a\u001b[201~ ls\u0000\r\nb")).toBe("a[201~ ls\nb");
  });
});

describe("messages with files", () => {
  const withFiles = (id: string): PendingInput => ({ ...input(id), attachments: [{ id: "a1", name: "n.png", mime: "image/png", size_bytes: 1, url: "https://x.test/a1" }] });

  it("pastes the text the render step builds, not the delivered text", async () => {
    const s = setup({ pending: [withFiles("i1")], render: async (i) => `${i.delivered_text}\n\n[Attached: /h/n.png]` });
    await s.tick();
    expect(s.log).toEqual(["i1:delivering", `paste:${JSON.stringify("[Dev via Draft] i1\n\n[Attached: /h/n.png]")}`, "enter"]);
  });

  it("fails the message as attachment_failed, and pastes nothing, when a file cannot be written", async () => {
    const s = setup({ pending: [withFiles("i1")], render: async () => { throw new Error("attachment_download_failed_403"); } });
    await s.tick();
    expect(s.log).toEqual(["i1:delivering", "i1:failed(attachment_failed)"]);
    expect(s.states.get("i1")).toBe("failed");
  });

  it("pastes the delivered text as before when there is no render step", async () => {
    const s = setup({ pending: [input("i1")] });
    await s.tick();
    expect(s.log).toContain(`paste:${JSON.stringify("[Dev via Draft] i1")}`);
  });
});
