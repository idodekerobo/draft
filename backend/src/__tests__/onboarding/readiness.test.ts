import { describe, expect, it } from "bun:test";
import { resolveReadiness, type ReadinessFacts } from "../../onboarding/readiness";

const base = (overrides: Partial<ReadinessFacts> = {}): ReadinessFacts => ({
  teamIntent: "create",
  membership: { organizationId: "org", teamId: "team", workspaceId: "ws" },
  identity: "ok",
  cancelled: false,
  claimed: true,
  authenticated: true,
  ...overrides,
});

describe("onboarding readiness", () => {
  it("asks for sign-in before the company name", () => {
    const choice = resolveReadiness(base({ authenticated: false, claimed: false, membership: null, teamIntent: null }));
    expect(choice.code).toBe("sign_in");
    expect(choice.message).toContain("draft onboarding resume --json");
  });

  it("asks the agent to confirm a company name before creating one", () => {
    const choice = resolveReadiness(base({ membership: null, teamIntent: null }));
    expect(choice.code).toBe("select_team");
    expect(choice.message).toContain("Guess a company name");
    expect(choice.message).toContain("wait until they agree");
    expect(choice.message).toContain("team named General");
  });

  it("is ready once the company and identity are in place", () => {
    const result = resolveReadiness(base());
    expect(result.status).toBe("ready");
    expect(result.message).toContain("Do not create the company, team, or workspace again");
    expect(result.message).not.toContain("--outcome");
  });

  it("fails a different confirmed identity instead of overwriting it", () => {
    expect(resolveReadiness(base({ identity: "conflict" })).code).toBe("identity_conflict");
  });
});
