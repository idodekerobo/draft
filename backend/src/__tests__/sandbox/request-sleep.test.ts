import { describe, expect, it } from "bun:test";
import { ServerError, SessionExpiredError, type HostServices } from "draft-core/host/services";
import { requestSleep } from "../../sandbox/host";
import { canSleep, IDLE_SLEEP_MS } from "../../sandbox/host/idle";

type Step = "ok" | Error;

function services(steps: Step[]) {
  const calls: Array<{ path: string; signal: boolean }> = [];
  const host = {
    fetchServer: async (path: string, init?: RequestInit) => {
      calls.push({ path, signal: init?.signal instanceof AbortSignal });
      const step = steps.shift() ?? "ok";
      if (step !== "ok") throw step;
      return new Response("{}");
    },
  } as unknown as HostServices;
  return { host, calls };
}

const options = (extra: Partial<Parameters<typeof requestSleep>[4]> = {}) => {
  const waits: number[] = [];
  return { waits, options: { terminating: () => false, sleep: async (ms: number) => void waits.push(ms), random: () => 0.5, ...extra } };
};

describe("requestSleep", () => {
  it("sleeps on the first answer, with a bounded request", async () => {
    const { host, calls } = services(["ok"]);
    const { options: o } = options();
    expect(await requestSleep(host, "base", "h", "idle", o)).toBe("slept");
    expect(calls).toEqual([{ path: "base/host/sleep", signal: true }]);
  });

  it("adds the extra fields to the request, read again on each attempt", async () => {
    const bodies: unknown[] = [];
    const host = { fetchServer: async (_path: string, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); if (bodies.length === 1) throw new Error("offline"); return new Response("{}"); } } as unknown as HostServices;
    let revision = 0;
    await requestSleep(host, "base", "h", "idle", options({ extraBody: () => ({ loginRevision: ++revision }) }).options);
    expect(bodies).toEqual([{ hostId: "h", loginRevision: 1 }, { hostId: "h", loginRevision: 2 }]);
  });

  it("returns to deliver when a message is pending", async () => {
    const { host } = services([new ServerError("inputs_pending")]);
    expect(await requestSleep(host, "base", "h", "idle", options().options)).toBe("inputs_pending");
  });

  it("stops asking when the session ended or this run is no longer its run", async () => {
    for (const code of ["session_ended", "session_changed", "session_sleeping"]) {
      const { host, calls } = services([new ServerError(code)]);
      expect(await requestSleep(host, "base", "h", "idle", options().options)).toBe("gone");
      expect(calls).toHaveLength(1);
    }
  });

  it("stays up and asks again after a timeout or a failure to reach the backend, backing off, until it gets an answer", async () => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    const { host, calls } = services([timeout, new TypeError("fetch failed"), new ServerError("session_sleep_failed"), "ok"]);
    const { options: o, waits } = options();
    expect(await requestSleep(host, "base", "h", "idle", o)).toBe("slept");
    expect(calls).toHaveLength(4);
    expect(waits).toEqual([1_500, 3_000, 6_000]);
  });

  it("caps the wait at a minute, and learns a committed sleep from a repeat after many lost answers", async () => {
    const failures = Array.from({ length: 8 }, () => new TypeError("fetch failed"));
    const { host } = services([...failures, "ok"]);
    const { options: o, waits } = options();
    expect(await requestSleep(host, "base", "h", "idle", o)).toBe("slept");
    expect(Math.max(...waits)).toBeLessThanOrEqual(60_000);
    expect(waits.at(-1)).toBe(45_000);
  });

  it("does not keep asking once the host is being terminated", async () => {
    const { host, calls } = services([new TypeError("fetch failed"), new TypeError("fetch failed")]);
    let terminating = false;
    const { options: o } = options({ terminating: () => terminating, sleep: async () => void (terminating = true) });
    expect(await requestSleep(host, "base", "h", "idle", o)).toBe("terminated");
    expect(calls).toHaveLength(1);
  });

  it("gives up on a rejected run token, which no retry fixes", async () => {
    const { host, calls } = services([new SessionExpiredError()]);
    expect(await requestSleep(host, "base", "h", "idle", options().options)).toBe("failed");
    expect(calls).toHaveLength(1);
  });
});

describe("canSleep with an unreported turn", () => {
  const idle = { now: 10 * IDLE_SLEEP_MS, turnRunning: false, lastInputAt: 0, openApprovalsSince: [], pendingInputs: 0, inputsCheckedAt: 10 * IDLE_SLEEP_MS };

  it("does not sleep until the server has been told how the last turn ended", () => {
    expect(canSleep(idle)).toBe(true);
    expect(canSleep({ ...idle, unreportedTurns: 1 })).toBe(false);
    expect(canSleep({ ...idle, unreportedTurns: 0 })).toBe(true);
  });
});
