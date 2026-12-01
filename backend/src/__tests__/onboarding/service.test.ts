import { beforeEach, describe, expect, it } from "bun:test";
import { resetPairingStore } from "../../auth/pairing-store";
import { createOnboardingService, type OnboardingDeps, type OnboardingSetup } from "../../onboarding/service";

function memoryRepo() {
  const rows: OnboardingSetup[] = [];
  const repo: OnboardingDeps["repo"] = {
    async insert(row) {
      if (row.userId && rows.some((item) => item.userId === row.userId && !item.cancelledAt && !item.finishedAt)) return "conflict";
      rows.push(row);
      return row;
    },
    async update(id, version, patch) {
      const index = rows.findIndex((item) => item.id === id && item.version === version);
      if (index < 0) return "conflict";
      rows[index] = patch as OnboardingSetup;
      return rows[index];
    },
    async get(id) {
      return rows.find((item) => item.id === id) ?? null;
    },
    async findActiveByUser(userId) {
      return rows.find((item) => item.userId === userId && !item.cancelledAt && !item.finishedAt) ?? null;
    },
    async findByCapabilityHash(hash) {
      return rows.find((item) => item.capabilityHash === hash && !item.cancelledAt) ?? null;
    },
    async countRecentAnonymous() {
      return rows.filter((item) => !item.userId).length;
    },
  };
  return { rows, repo };
}

function service(repo: OnboardingDeps["repo"], extras: Partial<OnboardingDeps> = {}) {
  const deps: OnboardingDeps = {
    repo,
    now: () => new Date("2026-12-01T00:00:00.000Z"),
    appUrl: "https://app.example",
    loadMembership: async () => ({ organizationId: null, teamId: null, workspaceId: null }),
    createTeam: async () => ({ error: "create_failed" }),
    acceptInvite: async () => ({ error: "join_failed" }),
    readIdentity: async () => "ok",
    syncIdentity: async () => "ok",
    markCompleted: async () => {},
    ...extras,
  };
  return createOnboardingService(deps);
}

describe("onboarding service", () => {
  beforeEach(() => resetPairingStore(() => Date.parse("2026-12-01T00:00:00.000Z")));

  it("returns the continuation secret once and hides it from later status", async () => {
    const { repo } = memoryRepo();
    const onboarding = service(repo);
    const started = await onboarding.start({ userId: null, capability: null });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.continuationUrl).toContain("token=");
    const token = new URL(started.continuationUrl!).searchParams.get("token")!;
    const status = await onboarding.status(started.view.setupId, { userId: null, capability: token });
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect(JSON.stringify(status)).not.toContain(token);
    expect(status.view.code).toBe("sign_in");
  });

  it("refuses to attach a setup to a different account", async () => {
    const { repo } = memoryRepo();
    const onboarding = service(repo);
    const started = await onboarding.start({ userId: null, capability: null });
    if (!started.ok) throw new Error("start failed");
    const token = new URL(started.continuationUrl!).searchParams.get("token")!;
    const claimed = await onboarding.resume({ setupId: started.view.setupId, userId: "user-a", capability: token });
    expect(claimed.ok).toBe(true);
    const other = await onboarding.status(started.view.setupId, { userId: "user-b", capability: token });
    expect(other.ok).toBe(false);
  });

  it("treats a lost create response as the team the user row now has", async () => {
    const { repo } = memoryRepo();
    let membership = { organizationId: null as string | null, teamId: null as string | null, workspaceId: null as string | null };
    const onboarding = service(repo, {
      loadMembership: async () => membership,
      createTeam: async () => {
        membership = { organizationId: "org", teamId: "team", workspaceId: "ws" };
        return { error: "already_in_organization" };
      },
    });
    const started = await onboarding.start({ userId: "user-a", capability: null, teamName: "Acme" });
    if (!started.ok) throw new Error("start failed");
    const resumed = await onboarding.resume({ setupId: started.view.setupId, userId: "user-a", capability: null });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.view.code).toBe("finished");
    expect(resumed.view.message).toContain("already finished");
  });

  it("creates the company, General team, and workspace from one signed-in start", async () => {
    const { rows, repo } = memoryRepo();
    const names: string[] = [];
    let membership = { organizationId: null as string | null, teamId: null as string | null, workspaceId: null as string | null };
    const onboarding = service(repo, {
      loadMembership: async () => membership,
      createTeam: async (_userId, name) => {
        names.push(name);
        membership = { organizationId: "org", teamId: "general", workspaceId: "ws-1" };
        return { workspaceId: "ws-1" };
      },
    });
    const started = await onboarding.start({ userId: "user-a", capability: null, teamName: "Acme" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(names).toEqual(["Acme"]);
    expect(rows[0]?.workspaceId).toBe("ws-1");
    expect(started.view.code).toBe("ready");
    expect(started.view.message).toContain("created together");
    expect(started.view.message).toContain("Do not create the company, team, or workspace again");
    expect(started.view.message).not.toContain("--outcome");
  });

  it("reports an existing team instead of opening another setup", async () => {
    const { rows, repo } = memoryRepo();
    const onboarding = service(repo, {
      loadMembership: async () => ({ organizationId: "org", teamId: "team", workspaceId: "ws-1" }),
    });
    const started = await onboarding.start({ userId: "user-a", capability: null });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.view.code).toBe("already_onboarded");
    expect(started.view.workspaceId).toBe("ws-1");
    expect(started.view.message).toContain("already signed in");
    expect(started.view.message).toContain("Do not run draft onboarding start");
    expect(rows).toHaveLength(0);
    const secondTeam = await onboarding.start({ userId: "user-a", capability: null, teamName: "Other" });
    expect(secondTeam.ok).toBe(false);
    if (secondTeam.ok) return;
    expect(secondTeam.code).toBe("membership_conflict");
  });

  it("does not let a cancelled setup approve a later pairing", async () => {
    const { repo } = memoryRepo();
    const onboarding = service(repo);
    const started = await onboarding.start({ userId: null, capability: null });
    if (!started.ok) throw new Error("start failed");
    const token = new URL(started.continuationUrl!).searchParams.get("token")!;
    await onboarding.resume({ setupId: started.view.setupId, userId: null, capability: token });
    await onboarding.cancel(started.view.setupId, { userId: null, capability: token });
    const gate = await onboarding.assertPairingApproval(started.view.setupId, "user-a");
    expect(gate).toEqual({ ok: false, error: "cancelled" });
  });
});
