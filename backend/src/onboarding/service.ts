import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  alreadyOnboardedView,
  ONBOARDING_RESUME_COMMAND,
  isOnboardingOutcome,
  type OnboardingOutcome,
  type OnboardingView,
} from "draft-core/onboarding";
import { formatConfirmCode } from "draft-core/device-pairing";
import { createPairing, dropPairingAttempt, pairingForAttempt } from "../auth/pairing-store";
import { resolveReadiness, type MeetingImportFacts, type MembershipFacts } from "./readiness";

const CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000;
const ANONYMOUS_LIMIT = 30;
const ANONYMOUS_WINDOW_MS = 60 * 60 * 1000;

export interface OnboardingSetup {
  id: string;
  userId: string | null;
  capabilityHash: string | null;
  capabilityExpiresAt: string | null;
  outcomes: OnboardingOutcome[] | null;
  teamIntent: "create" | "join" | null;
  teamName: string | null;
  inviteToken: string | null;
  workspaceId: string | null;
  pairingAttemptId: string | null;
  pairingExpiresAt: string | null;
  version: number;
  cancelledAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface OnboardingRepo {
  insert(row: OnboardingSetup): Promise<OnboardingSetup | "conflict">;
  update(id: string, version: number, patch: Partial<OnboardingSetup>): Promise<OnboardingSetup | "conflict">;
  get(id: string): Promise<OnboardingSetup | null>;
  findActiveByUser(userId: string): Promise<OnboardingSetup | null>;
  findByCapabilityHash(hash: string): Promise<OnboardingSetup | null>;
  countRecentAnonymous(sinceIso: string): Promise<number>;
}

export interface OnboardingCaller {
  userId: string | null;
  capability: string | null;
}

export interface StartInput extends OnboardingCaller {
  setupId?: string | null;
  outcomes?: OnboardingOutcome[] | null;
  noOutcome?: boolean;
  teamName?: string | null;
  inviteToken?: string | null;
}

export interface ResumeInput extends OnboardingCaller {
  setupId: string;
  reissue?: boolean;
}

export type OnboardingResult =
  | { ok: true; view: OnboardingView; continuationUrl?: string }
  | { ok: false; status: number; code: string; message: string };

export interface OnboardingDeps {
  repo: OnboardingRepo;
  now(): Date;
  appUrl: string;
  loadMembership(userId: string): Promise<MembershipFacts | null>;
  createTeam(userId: string, name: string): Promise<{ workspaceId: string } | { error: "already_in_organization" | "create_failed" }>;
  acceptInvite(userId: string, token: string): Promise<{ workspaceId: string | null } | { error: string }>;
  readIdentity(userId: string, workspaceId: string): Promise<"ok" | "conflict" | "missing">;
  syncIdentity(userId: string, workspaceId: string): Promise<"ok" | "conflict" | "missing">;
  meetingConnection(workspaceId: string, userId: string): Promise<{ provider: "fireflies" | "granola"; status: "connected" | "pending" } | null>;
  meetingImport(workspaceId: string, userId: string): Promise<MeetingImportFacts | null>;
  runMeetingImport(workspaceId: string, userId: string): Promise<MeetingImportFacts>;
  markCompleted(userId: string, at: string): Promise<void>;
}

const hashCapability = (capability: string) => createHash("sha256").update(capability).digest("hex");

function failed(status: number, code: string, message: string): OnboardingResult {
  return { ok: false, status, code, message };
}

function viewOf(setup: OnboardingSetup, resolved: Pick<OnboardingView, "status" | "code" | "message" | "steps" | "nextAction">): OnboardingView {
  return {
    setupId: setup.id,
    ...resolved,
    resumeCommand: ONBOARDING_RESUME_COMMAND,
    version: setup.version,
    outcomes: setup.outcomes,
    teamIntent: setup.teamIntent,
  };
}

function capabilityValid(setup: OnboardingSetup, capability: string | null, now: Date): boolean {
  if (!capability || !setup.capabilityHash || !setup.capabilityExpiresAt) return false;
  if (new Date(setup.capabilityExpiresAt).getTime() <= now.getTime()) return false;
  const actual = Buffer.from(hashCapability(capability));
  const expected = Buffer.from(setup.capabilityHash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function canSee(setup: OnboardingSetup, caller: OnboardingCaller, now: Date): "owner" | "capability" | "denied" {
  if (caller.userId && setup.userId === caller.userId) return "owner";
  if (!setup.userId && capabilityValid(setup, caller.capability, now)) return "capability";
  if (setup.userId && capabilityValid(setup, caller.capability, now)) return "denied";
  if (caller.userId && setup.userId && setup.userId !== caller.userId) return "denied";
  return "denied";
}

export function createOnboardingService(deps: OnboardingDeps) {
  async function save(setup: OnboardingSetup, patch: Partial<OnboardingSetup>): Promise<OnboardingSetup | "conflict"> {
    const next = { ...setup, ...patch, version: setup.version + 1 };
    const saved = await deps.repo.update(setup.id, setup.version, next);
    return saved === "conflict" ? "conflict" : saved;
  }

  async function describe(setup: OnboardingSetup, caller: OnboardingCaller, revealPairing: boolean): Promise<OnboardingResult> {
    const now = deps.now();
    const access = canSee(setup, caller, now);
    if (access === "denied") return failed(404, "not_found", "That setup does not exist or belongs to another account.");
    if (setup.cancelledAt) {
      return { ok: true, view: viewOf(setup, resolveReadiness(blank(setup, caller, "missing"))) };
    }
    if (setup.finishedAt) {
      return {
        ok: true,
        view: viewOf(setup, {
          status: "ready",
          code: "finished",
          message: "This setup is already finished. The account and team are in place. Do not run start and do not ask the person to sign in again. Continue the job you were asked to do. Confirm the workspace with draft auth whoami --json.",
          steps: [{ id: "setup", state: "done" }],
        }),
      };
    }

    const authenticated = Boolean(caller.userId);
    const claimed = Boolean(setup.userId);
    let membership: MembershipFacts | null = null;
    let identity: "ok" | "conflict" | "missing" = "missing";
    let meetingConnection: Awaited<ReturnType<OnboardingDeps["meetingConnection"]>> = null;
    let meetingImport: MeetingImportFacts | null = null;
    if (access === "owner" && caller.userId) {
      membership = await deps.loadMembership(caller.userId);
      if (membership?.workspaceId) {
        identity = await deps.readIdentity(caller.userId, membership.workspaceId);
        if (setup.outcomes?.includes("meeting-follow-ups")) {
          meetingConnection = await deps.meetingConnection(membership.workspaceId, caller.userId);
          meetingImport = await deps.meetingImport(membership.workspaceId, caller.userId);
        }
      }
    }
    const resolved = resolveReadiness({
      outcomes: setup.outcomes,
      teamIntent: setup.teamIntent,
      membership: access === "owner" ? membership : null,
      identity,
      meetingConnection,
      meetingImport,
      cancelled: false,
      claimed: access === "capability" ? false : claimed,
      authenticated: access === "capability" ? false : authenticated,
    });
    if (resolved.code === "sign_in" && setup.pairingAttemptId) {
      const pairing = pairingForAttempt(setup.pairingAttemptId);
      if (pairing && revealPairing) {
        resolved.message = "Open nextAction.url and have the person type nextAction.confirmCode on that page. Then run draft onboarding resume --json. Do not ask them to paste a password or token into chat.";
        resolved.nextAction = {
          action: "sign_in",
          url: `${deps.appUrl}/link?code=${encodeURIComponent(pairing.code)}&setup=${encodeURIComponent(setup.id)}`,
          confirmCode: formatConfirmCode(pairing.confirmCode),
          expiresAt: pairing.expiresAt,
          command: ONBOARDING_RESUME_COMMAND,
        };
      } else if (pairing) {
        resolved.message = "Sign-in already started. Run draft onboarding resume --json to print the link and code. This status output leaves those secrets out.";
        resolved.nextAction = { action: "sign_in", expiresAt: pairing.expiresAt, command: ONBOARDING_RESUME_COMMAND };
      }
    }
    return { ok: true, view: viewOf(setup, resolved) };
  }

  async function start(input: StartInput): Promise<OnboardingResult> {
    const now = deps.now();
    const outcomes = input.noOutcome ? [] : input.outcomes && input.outcomes.length ? input.outcomes : null;
    if (outcomes?.some((outcome) => !isOnboardingOutcome(outcome))) return failed(400, "invalid_outcome", "Unknown outcome. Use meeting-follow-ups, teammate-handoff, or gtm-routine.");
    if (input.teamName && input.inviteToken) return failed(400, "invalid_team", "Pass --team-name or --invite, not both.");

    let existing: OnboardingSetup | null = null;
    if (input.setupId) existing = await deps.repo.get(input.setupId);
    else if (input.userId) existing = await deps.repo.findActiveByUser(input.userId);
    if (existing && !existing.cancelledAt && !existing.finishedAt) {
      const access = canSee(existing, input, now);
      if (access === "denied") return failed(404, "not_found", "That setup does not exist or belongs to another account.");
      const conflict = intentConflict(existing, outcomes, input.teamName ?? null, input.inviteToken ?? null);
      if (conflict) return failed(409, "intent_conflict", "This setup already has a different team or outcome. Run draft onboarding cancel --json, then draft onboarding start --json with the team and outcome you want.");
      const patch: Partial<OnboardingSetup> = {};
      if (existing.outcomes === null && outcomes) patch.outcomes = outcomes;
      if (!existing.teamIntent && input.teamName) {
        patch.teamIntent = "create";
        patch.teamName = input.teamName;
      }
      if (!existing.teamIntent && input.inviteToken) {
        patch.teamIntent = "join";
        patch.inviteToken = input.inviteToken;
      }
      const saved = Object.keys(patch).length ? await save(existing, patch) : existing;
      if (saved === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
      return describe(saved, input, false);
    }

    if (input.userId) {
      const membership = await deps.loadMembership(input.userId);
      if (membership?.workspaceId) {
        if (input.teamName || input.inviteToken) {
          return failed(409, "membership_conflict", "This account is already in a team. Do not create or join another. Run draft onboarding status --json and continue the job you were asked to do.");
        }
        return { ok: true, view: alreadyOnboardedView(membership.workspaceId) };
      }
    }
    if (!input.userId) {
      const recent = await deps.repo.countRecentAnonymous(new Date(now.getTime() - ANONYMOUS_WINDOW_MS).toISOString());
      if (recent >= ANONYMOUS_LIMIT) return failed(429, "too_many_requests", "Too many setups were started from this network. Wait, then run draft onboarding start --json again.");
    }
    const capability = randomBytes(32).toString("base64url");
    const row: OnboardingSetup = {
      id: randomUUID(),
      userId: input.userId,
      capabilityHash: input.userId ? null : hashCapability(capability),
      capabilityExpiresAt: input.userId ? null : new Date(now.getTime() + CAPABILITY_TTL_MS).toISOString(),
      outcomes,
      teamIntent: input.inviteToken ? "join" : input.teamName ? "create" : null,
      teamName: input.teamName ?? null,
      inviteToken: input.inviteToken ?? null,
      workspaceId: null,
      pairingAttemptId: null,
      pairingExpiresAt: null,
      version: 1,
      cancelledAt: null,
      finishedAt: null,
      createdAt: now.toISOString(),
    };
    const inserted = await deps.repo.insert(row);
    if (inserted === "conflict" && input.userId) {
      const active = await deps.repo.findActiveByUser(input.userId);
      if (active) return describe(active, input, false);
      return failed(409, "conflict", "A setup already exists for this account. Run draft onboarding status --json and follow its message.");
    }
    if (inserted === "conflict") return failed(409, "conflict", "Could not start setup. Run draft onboarding status --json and follow its message.");
    const described = await describe(inserted, { userId: input.userId, capability }, false);
    if (!described.ok || input.userId) return described;
    return { ...described, continuationUrl: `${deps.appUrl}/onboarding/continue?token=${encodeURIComponent(capability)}` };
  }

  async function load(setupId: string, caller: OnboardingCaller): Promise<OnboardingSetup | OnboardingResult> {
    const setup = await deps.repo.get(setupId);
    if (!setup) return failed(404, "not_found", "That setup does not exist.");
    const access = canSee(setup, caller, deps.now());
    if (access === "denied") return failed(404, "not_found", "That setup does not exist or belongs to another account.");
    return setup;
  }

  async function status(setupId: string, caller: OnboardingCaller): Promise<OnboardingResult> {
    const setup = await load(setupId, caller);
    if ("ok" in setup) return setup;
    return describe(setup, caller, false);
  }

  async function session(caller: OnboardingCaller): Promise<OnboardingResult> {
    if (caller.userId) {
      const active = await deps.repo.findActiveByUser(caller.userId);
      if (active) return describe(active, caller, false);
    }
    if (caller.capability) {
      const setup = await deps.repo.findByCapabilityHash(hashCapability(caller.capability));
      if (setup) return describe(setup, caller, false);
    }
    return failed(404, "not_found", "No setup is in progress.");
  }

  async function current(userId: string): Promise<OnboardingResult> {
    const setup = await deps.repo.findActiveByUser(userId);
    if (!setup) return failed(404, "not_found", "No setup is in progress.");
    return describe(setup, { userId, capability: null }, false);
  }

  async function resume(input: ResumeInput): Promise<OnboardingResult> {
    const loaded = await load(input.setupId, input);
    if ("ok" in loaded) return loaded;
    let setup = loaded;
    if (setup.cancelledAt) return describe(setup, input, false);
    if (setup.finishedAt) return describe(setup, input, false);

    if (input.userId && !setup.userId) {
      if (!capabilityValid(setup, input.capability, deps.now())) {
        return failed(403, "capability_required", "Open the continuation link printed by the first start before attaching this setup to an account. Status does not reprint that link. If it is gone, run draft onboarding cancel --json and start again.");
      }
      const claimed = await save(setup, { userId: input.userId, capabilityHash: null, capabilityExpiresAt: null });
      if (claimed === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
      setup = claimed;
    }

    if (!setup.userId) {
      const live = setup.pairingAttemptId && !input.reissue ? pairingForAttempt(setup.pairingAttemptId) : null;
      if (!live) {
        const issued = createPairing({ client: "Draft CLI onboarding", setupId: setup.id });
        const expiresAt = new Date(deps.now().getTime() + 5 * 60 * 1000).toISOString();
        const saved = await save(setup, { pairingAttemptId: issued.attemptId, pairingExpiresAt: expiresAt });
        if (saved === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
        setup = saved;
      }
      return describe(setup, input, true);
    }

    if (!input.userId) return describe(setup, input, false);

    const membership = await deps.loadMembership(input.userId);
    if (!membership?.workspaceId && setup.teamIntent === "create" && setup.teamName) {
      const created = await deps.createTeam(input.userId, setup.teamName);
      if ("error" in created && created.error === "create_failed") return failed(500, "create_failed", "Could not create the team. Run draft onboarding resume --json to try again.");
      const after = await deps.loadMembership(input.userId);
      if (!after?.workspaceId) return failed(409, "membership_conflict", "This account is already in a different team. Onboarding will not switch teams. Run draft auth whoami --json and use that workspace.");
      if (setup.workspaceId && setup.workspaceId !== after.workspaceId) {
        return failed(409, "membership_conflict", "This account is already in a different team. Onboarding will not switch teams. Run draft auth whoami --json and use that workspace.");
      }
      const saved = await save(setup, { workspaceId: after.workspaceId });
      if (saved === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
      setup = saved;
    } else if (!membership?.workspaceId && setup.teamIntent === "join" && setup.inviteToken) {
      const joined = await deps.acceptInvite(input.userId, setup.inviteToken);
      if ("error" in joined) return failed(409, joined.error, "Could not join that team. Check the invite token or URL, then run draft onboarding start --json --invite <token-or-url> again.");
      const saved = await save(setup, { workspaceId: joined.workspaceId });
      if (saved === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
      setup = saved;
    } else if (membership?.workspaceId && !setup.workspaceId) {
      const saved = await save(setup, { workspaceId: membership.workspaceId });
      if (saved === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
      setup = saved;
    }

    if (setup.workspaceId) await deps.syncIdentity(input.userId, setup.workspaceId);
    const described = await describe(setup, input, false);
    if (!described.ok) return described;
    if (described.view.code === "import_meetings" || described.view.code === "import_failed") {
      const workspaceId = setup.workspaceId ?? membership?.workspaceId;
      if (workspaceId) await deps.runMeetingImport(workspaceId, input.userId);
      return describe(setup, input, false);
    }
    if (described.view.code === "identity_pending" && setup.workspaceId) {
      await deps.syncIdentity(input.userId, setup.workspaceId);
      return describe(setup, input, false);
    }
    if (described.view.status === "ready" && described.view.code === "ready") {
      const at = deps.now().toISOString();
      const saved = await save(setup, { finishedAt: at });
      if (saved === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
      await deps.markCompleted(input.userId, at);
      return describe(saved, input, false);
    }
    return described;
  }

  async function cancel(setupId: string, caller: OnboardingCaller): Promise<OnboardingResult> {
    const loaded = await load(setupId, caller);
    if ("ok" in loaded) return loaded;
    if (loaded.pairingAttemptId) dropPairingAttempt(loaded.pairingAttemptId);
    if (loaded.cancelledAt) return describe(loaded, caller, false);
    const saved = await save(loaded, { cancelledAt: deps.now().toISOString(), capabilityHash: null, capabilityExpiresAt: null });
    if (saved === "conflict") return failed(409, "conflict", "The setup changed while this command ran. Run draft onboarding status --json and follow its message.");
    return describe(saved, caller, false);
  }

  async function assertPairingApproval(setupId: string, userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const setup = await deps.repo.get(setupId);
    if (!setup || setup.cancelledAt) return { ok: false, error: "cancelled" };
    if (setup.userId && setup.userId !== userId) return { ok: false, error: "account_mismatch" };
    return { ok: true };
  }

  return { start, status, session, current, resume, cancel, assertPairingApproval };
}

function blank(setup: OnboardingSetup, caller: OnboardingCaller, identity: "ok" | "conflict" | "missing") {
  return {
    outcomes: setup.outcomes,
    teamIntent: setup.teamIntent,
    membership: null,
    identity,
    meetingConnection: null,
    meetingImport: null,
    cancelled: Boolean(setup.cancelledAt),
    claimed: Boolean(setup.userId),
    authenticated: Boolean(caller.userId),
  };
}

function intentConflict(setup: OnboardingSetup, outcomes: OnboardingOutcome[] | null, teamName: string | null, inviteToken: string | null): boolean {
  if (setup.outcomes && outcomes && setup.outcomes.join() !== outcomes.join()) return true;
  if (setup.outcomes && outcomes === null && setup.outcomes.length === 0) return false;
  if (setup.teamIntent === "create" && inviteToken) return true;
  if (setup.teamIntent === "join" && teamName) return true;
  if (setup.teamIntent === "create" && teamName && setup.teamName !== teamName) return true;
  if (setup.teamIntent === "join" && inviteToken && setup.inviteToken !== inviteToken) return true;
  return false;
}

export type OnboardingService = ReturnType<typeof createOnboardingService>;
