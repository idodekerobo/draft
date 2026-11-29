import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { TurnReporter, transcriptEndsTurn, type PendingTurn, type TurnReporterDeps } from "../../host/turn-reporter";

function setup(overrides: Partial<TurnReporterDeps> & { endsTurn?: () => boolean } = {}) {
  const state = { pending: [] as PendingTurn[], counter: 0 };
  const posted: string[] = [];
  const errors: unknown[] = [];
  const log: string[] = [];
  let clock = 0;
  const deps: TurnReporterDeps = {
    pending: () => state.pending,
    counter: () => state.counter,
    keyPrefix: () => "native-1",
    save: (pending, counter) => {
      state.pending = pending;
      state.counter = counter;
    },
    flush: async () => {
      log.push("flush");
      return true;
    },
    post: async (turn) => {
      log.push(`post:${turn.turnKey}:${turn.outcome}`);
      posted.push(turn.turnKey);
    },
    endsTurn: () => true,
    sleep: async (ms) => {
      clock += ms;
    },
    isStopped: () => false,
    onError: (error) => errors.push(error),
    now: () => clock,
    ...overrides,
  };
  return { reporter: new TurnReporter(deps), state, posted, errors, log, clock: () => clock };
}

const settled = () => new Promise<void>((done) => setTimeout(done, 0));

describe("TurnReporter", () => {
  it("reports a turn after flushing what it wrote, and forgets it once the server has it", async () => {
    const t = setup();
    t.reporter.record("completed");
    await settled();
    expect(t.log).toEqual(["flush", "post:native-1:1:completed"]);
    expect(t.state.pending).toEqual([]);
    expect(t.state.counter).toBe(1);
  });

  it("keeps a short turn that follows another: both are reported, in order, with no turn lost", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((done) => (release = done));
    const t = setup({ flush: async () => { await gate; return true; } });
    t.reporter.record("completed");
    t.reporter.record("completed");
    t.reporter.record("interrupted");
    expect(t.state.pending.map((turn) => turn.turnKey)).toEqual(["native-1:1", "native-1:2", "native-1:3"]);
    release();
    await settled();
    await settled();
    expect(t.posted).toEqual(["native-1:1", "native-1:2", "native-1:3"]);
    expect(t.state.pending).toEqual([]);
  });

  it("does not wait when the transcript already holds the closing line", async () => {
    const t = setup({ endsTurn: () => true });
    t.reporter.record("completed");
    await settled();
    expect(t.clock()).toBe(0);
  });

  it("waits only until the closing line shows up, and no longer", async () => {
    let polls = 0;
    const t = setup({ endsTurn: () => ++polls > 3, pollMs: 100 });
    t.reporter.record("completed");
    await settled();
    expect(t.clock()).toBe(300);
    expect(t.posted).toEqual(["native-1:1"]);
  });

  it("gives up waiting after the limit, so a turn with no closing text is still reported", async () => {
    const t = setup({ endsTurn: () => false, readyWaitMs: 1_000, pollMs: 250 });
    t.reporter.record("completed");
    await settled();
    expect(t.clock()).toBe(1_000);
    expect(t.posted).toEqual(["native-1:1"]);
  });

  it("does not wait for an interrupted turn, or for a turn that a later one follows", async () => {
    const t = setup({ endsTurn: () => false, readyWaitMs: 1_000 });
    t.reporter.record("interrupted");
    await settled();
    expect(t.clock()).toBe(0);
    const later = setup({ endsTurn: () => false, readyWaitMs: 1_000, flush: async () => true });
    later.state.pending = [{ turnKey: "native-1:1", outcome: "completed" }, { turnKey: "native-1:2", outcome: "completed" }];
    later.state.counter = 2;
    await later.reporter.drain();
    // Only the newest turn waited.
    expect(later.clock()).toBe(1_000);
    expect(later.posted).toEqual(["native-1:1", "native-1:2"]);
  });

  it("keeps the turn when the flush falls behind or the post fails, and reports it on the next pass", async () => {
    let caughtUp = false;
    let failPost = true;
    const t = setup({
      flush: async () => caughtUp,
      post: async () => {
        if (failPost) throw new Error("api down");
      },
    });
    t.reporter.record("completed");
    await settled();
    expect(t.state.pending).toHaveLength(1);
    caughtUp = true;
    await t.reporter.drain();
    expect(t.errors).toHaveLength(1);
    expect(t.state.pending).toHaveLength(1);
    failPost = false;
    t.reporter.record("interrupted");
    await settled();
    await t.reporter.drain();
    expect(t.state.pending).toEqual([]);
  });

  it("reports turns saved before a restart with the keys they were given", async () => {
    const t = setup();
    t.state.pending = [{ turnKey: "native-1:7", outcome: "completed" }];
    t.state.counter = 7;
    expect(t.reporter.hasPending()).toBe(true);
    await t.reporter.drain();
    expect(t.posted).toEqual(["native-1:7"]);
    t.reporter.record("completed");
    await settled();
    expect(t.posted).toEqual(["native-1:7", "native-1:8"]);
  });

  it("does nothing once the host has stopped", async () => {
    const t = setup({ isStopped: () => true });
    t.reporter.record("completed");
    await settled();
    expect(t.posted).toEqual([]);
    expect(t.state.pending).toHaveLength(1);
  });
});

describe("transcriptEndsTurn", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const file = (lines: unknown[], trailing = "") => {
    const dir = mkdtempSync(join(tmpdir(), "turn-"));
    dirs.push(dir);
    const path = join(dir, "t.jsonl");
    writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n" + trailing);
    return path;
  };
  const user = (content: unknown) => ({ type: "user", message: { role: "user", content } });
  const assistant = (...types: string[]) => ({ type: "assistant", message: { role: "assistant", content: types.map((type) => ({ type })) } });

  it("is true when the last conversational line is an assistant message that ends in text", () => {
    expect(transcriptEndsTurn(file([user("hi"), assistant("thinking", "text")]))).toBe(true);
  });

  it("is false while the last line is the user's, a tool result, or an assistant tool call", () => {
    expect(transcriptEndsTurn(file([user("hi")]))).toBe(false);
    expect(transcriptEndsTurn(file([user("hi"), assistant("tool_use"), user([{ type: "tool_result" }])]))).toBe(false);
    expect(transcriptEndsTurn(file([user("hi"), assistant("text", "tool_use")]))).toBe(false);
  });

  it("skips system and attachment lines after the closing message", () => {
    expect(transcriptEndsTurn(file([user("hi"), assistant("text"), { type: "system", subtype: "turn_duration" }, { type: "attachment" }]))).toBe(true);
  });

  it("ignores a last line that is still being written", () => {
    expect(transcriptEndsTurn(file([user("hi"), assistant("text")], '{"type":"assistant","message":{"role":"assis'))).toBe(true);
    expect(transcriptEndsTurn(file([user("hi")], '{"type":"assistant","message":{"role":"assis'))).toBe(false);
  });

  it("is true for a missing or empty transcript, so a problem here never holds a report back", () => {
    expect(transcriptEndsTurn("/no/such/file.jsonl")).toBe(true);
    expect(transcriptEndsTurn(file([]))).toBe(true);
  });
});
