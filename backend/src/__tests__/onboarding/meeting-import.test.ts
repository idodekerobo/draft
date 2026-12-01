import { describe, expect, it } from "bun:test";
import { emptyMeetingImport, planMeetingImport } from "../../onboarding/meeting-import";

describe("meeting import plan", () => {
  it("stops at five and skips ids already imported", () => {
    const current = { ...emptyMeetingImport(), sourceIds: ["a", "b"], status: "running" as const };
    const plan = planMeetingImport(current, ["b", "c", "d", "e", "f", "g"]);
    expect(plan.ingest).toEqual(["c", "d", "e"]);
    expect(plan.next.sourceIds).toEqual(["a", "b", "c", "d", "e"]);
    expect(plan.next.status).toBe("ready");
  });

  it("records an empty import when nothing is accessible", () => {
    expect(planMeetingImport(emptyMeetingImport(), []).next.status).toBe("empty");
  });
});
