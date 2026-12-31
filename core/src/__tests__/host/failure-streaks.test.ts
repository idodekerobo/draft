import { describe, expect, test } from "bun:test";
import { FailureStreaks, REPORT_AFTER_MS } from "../../host/failure-streaks";

/** Tries every 10s for `ms`, and returns whether any try asked for a report. */
function failFor(streaks: FailureStreaks, clock: { at: number }, ms: number, key = "heartbeat"): boolean {
  let report = false;
  for (let passed = 0; passed <= ms; passed += 10_000) {
    report = streaks.failed(key) || report;
    if (passed < ms) clock.at += 10_000;
  }
  return report;
}

function setup() {
  const clock = { at: 0 };
  return { clock, streaks: new FailureStreaks(() => clock.at) };
}

describe("FailureStreaks", () => {
  test("reports only after failures last long enough", () => {
    const { clock, streaks } = setup();
    expect(failFor(streaks, clock, REPORT_AFTER_MS - 10_000)).toBe(false);
    clock.at += 10_000;
    expect(streaks.failed("heartbeat")).toBe(true);
    streaks.dispose();
  });

  test("a success starts the count again", () => {
    const { clock, streaks } = setup();
    failFor(streaks, clock, 100_000);
    streaks.succeeded("heartbeat");
    expect(failFor(streaks, clock, 100_000)).toBe(false);
    streaks.dispose();
  });

  test("short wakes between sleeps never add up to a report", () => {
    const { clock, streaks } = setup();
    for (let wake = 0; wake < 30; wake++) {
      expect(failFor(streaks, clock, 10_000)).toBe(false);
      clock.at += 40_000;
    }
    streaks.dispose();
  });
});
