import { describe, expect, it } from "bun:test";
import { cloudStartNotice, sessionCondition, type ConditionSession } from "../session-condition";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const cloud: ConditionSession = { status: "starting", started_at: "2026-12-08T11:59:00Z", last_event_at: null, execution_target: "sandbox", last_seq: 0, end_reason: null, folder_name: "draft" };
const input = (id: string, state: string, reason: string | null, createdAt: string, mine = true) => ({ id, state, reason, created_at: createdAt, mine });

describe("sessionCondition", () => {
  it("names a cloud session that never ran Could not start, and says why", () => {
    const condition = sessionCondition({ ...cloud, status: "ended", end_reason: "start_failed" }, [], NOW);
    expect(condition).toMatchObject({ key: "start_failed", label: "Could not start", hostWait: false, undelivered: [] });
    expect(condition.detail).toBe("The machine could not be set up. Start a new session to try again.");
  });

  it("keeps the wording of older start failures", () => {
    expect(sessionCondition({ ...cloud, status: "ended", end_reason: "seed_failed" }, [], NOW).detail).toContain("repository could not be copied in");
    expect(sessionCondition({ ...cloud, status: "ended", end_reason: "host_failed" }, [], NOW).key).toBe("start_failed");
  });

  it("says only Ended for a session that ran, even when it ended at a start", () => {
    const condition = sessionCondition({ ...cloud, status: "ended", end_reason: "start_failed", last_seq: 36 }, [], NOW);
    expect(condition).toMatchObject({ key: "ended", label: "Ended", detail: null });
  });

  it("lists failed messages newest first, with the line the sender sees", () => {
    const inputs = [
      input("old", "failed", "session_ended", "2026-12-08T11:00:00Z"),
      input("queued", "queued", null, "2026-12-08T11:30:00Z"),
      input("new", "failed", "wake_failed", "2026-12-08T11:50:00Z", false),
    ];
    expect(sessionCondition({ ...cloud, status: "sleeping", last_seq: 40 }, inputs, NOW).undelivered).toEqual([
      { inputId: "new", mine: false, line: "Not delivered: the session could not wake" },
      { inputId: "old", mine: true, line: "Not delivered: the session ended" },
    ]);
  });

  it("tells waking from starting by the waking flag alone", () => {
    expect(sessionCondition({ ...cloud, waking: true, last_seq: 12 }, [], NOW)).toMatchObject({ key: "waking", hostWait: "cloud_waking" });
    expect(sessionCondition({ ...cloud, last_seq: 12 }, [], NOW)).toMatchObject({ key: "starting", hostWait: "cloud_starting" });
    expect(sessionCondition({ ...cloud, waking: true }, [], NOW).detail).toContain("starting again with your files");
  });

  it("falls back to the plain label when optional fields are missing", () => {
    expect(sessionCondition({ status: "host_offline", started_at: "2026-12-08T11:00:00Z" }, [], NOW)).toMatchObject({ key: "host_offline", label: "Host offline", hostWait: "local", detail: null });
    expect(sessionCondition({ status: "ended", started_at: "2026-12-08T11:00:00Z", end_reason: "start_failed" }, [], NOW).key).toBe("ended");
  });

  it("the notice and the condition agree", () => {
    const failed = { ...cloud, status: "ended" as const, end_reason: "launch_failed" };
    expect(sessionCondition(failed, [], NOW).detail).toBe(cloudStartNotice(failed)!.detail);
  });
});
