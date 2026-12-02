import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findRollout, parseRolloutMeta, validRollout, validRolloutFile } from "../host/drivers/codex/rollout";

const THREAD = "01a2380e-06ff-7852-b734-d34bca1196cb";
const REL = `sessions/2026/12/02/rollout-2026-12-02T19-39-34-${THREAD}.jsonl`;
const meta = JSON.stringify({ type: "session_meta", payload: { id: THREAD, cwd: "/data/ws" } });
const good = `${meta}\n${JSON.stringify({ type: "event_msg", payload: {} })}\n`;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rollout-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("finding a rollout", () => {
  it("returns its path under the Codex home, and null when it is missing or the id is not a thread id", () => {
    expect(findRollout(home, THREAD)).toBeNull();
    mkdirSync(join(home, "sessions/2026/12/02"), { recursive: true });
    writeFileSync(join(home, REL), good);
    writeFileSync(join(home, "sessions/2026/12/02/rollout-2026-12-02T19-39-34-other.jsonl"), good);
    expect(findRollout(home, THREAD)).toBe(REL);
    expect(findRollout(home, "../etc")).toBeNull();
  });
});

describe("a rollout's validity", () => {
  it("needs every line to be JSON and the first record to name the thread", () => {
    expect(validRollout(good, THREAD)).toBe(true);
    expect(validRollout(`Connecting to fdaa...\n${good}`, THREAD)).toBe(false);
    expect(validRollout(good, "01a2380e-06ff-7852-b734-000000000000")).toBe(false);
    expect(validRollout("", THREAD)).toBe(false);
    expect(validRollout(`${good}{broken`, THREAD)).toBe(false);
  });

  it("checks a file, and a missing file is not valid", () => {
    writeFileSync(join(home, "r.jsonl"), good);
    expect(validRolloutFile(join(home, "r.jsonl"), THREAD)).toBe(true);
    expect(validRolloutFile(join(home, "none.jsonl"), THREAD)).toBe(false);
  });
});

describe("a backup's description", () => {
  it("is read when it names a rollout of the thread under sessions, and refused otherwise", () => {
    expect(parseRolloutMeta(JSON.stringify({ threadId: THREAD, relativePath: REL, cliVersion: "0.166.0" }), THREAD)).toEqual({ threadId: THREAD, relativePath: REL, cliVersion: "0.166.0" });
    for (const relativePath of [`../../x/${REL}`, "auth.json", `sessions/2026/12/02/../../../auth.json`, `/abs/${REL}`]) {
      expect(parseRolloutMeta(JSON.stringify({ threadId: THREAD, relativePath }), THREAD)).toBeNull();
    }
    expect(parseRolloutMeta(JSON.stringify({ threadId: "other", relativePath: REL }), THREAD)).toBeNull();
    expect(parseRolloutMeta("nope", THREAD)).toBeNull();
  });
});
