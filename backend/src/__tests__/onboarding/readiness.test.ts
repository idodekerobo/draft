import { describe, expect, it } from "bun:test";
import { resolveReadiness, type ReadinessFacts } from "../../onboarding/readiness";

const base = (overrides: Partial<ReadinessFacts> = {}): ReadinessFacts => ({
  outcomes: [],
  teamIntent: "create",
  membership: { organizationId: "org", teamId: "team", workspaceId: "ws" },
  identity: "ok",
  meetingConnection: null,
  meetingImport: null,
  cancelled: false,
  claimed: true,
  authenticated: true,
  ...overrides,
});

describe("onboarding readiness", () => {
  it("asks for an outcome before sign-in", () => {
    const choice = resolveReadiness(base({ outcomes: null, authenticated: false, claimed: false, membership: null }));
    expect(choice.code).toBe("choose_outcomes");
    expect(choice.message).toContain("draft onboarding start --json");
  });

  it("is ready for an explicit no-outcome setup once the team is verified", () => {
    expect(resolveReadiness(base()).status).toBe("ready");
  });

  it("does not treat a pending connection as ready", () => {
    const result = resolveReadiness(base({
      outcomes: ["meeting-follow-ups"],
      meetingConnection: { provider: "granola", status: "pending" },
    }));
    expect(result.status).toBe("pending");
    expect(result.code).toBe("provider_pending");
    expect(result.message).toContain("Do not start another connection");
  });

  it("keeps an empty meeting import visible and ready", () => {
    const result = resolveReadiness(base({
      outcomes: ["meeting-follow-ups"],
      meetingConnection: { provider: "fireflies", status: "connected" },
      meetingImport: { status: "empty", imported: 0, errors: [] },
    }));
    expect(result.status).toBe("ready");
    expect(result.steps.find((step) => step.id === "meetings")?.detail).toBe("no accessible meetings");
  });

  it("fails a different confirmed identity instead of overwriting it", () => {
    expect(resolveReadiness(base({ identity: "conflict" })).code).toBe("identity_conflict");
  });
});
