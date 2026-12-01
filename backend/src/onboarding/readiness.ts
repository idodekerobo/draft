import {
  COMPANY_NAME_MESSAGE,
  ONBOARDING_RESUME_COMMAND,
  type OnboardingStep,
  type OnboardingView,
} from "draft-core/onboarding";

export interface MembershipFacts {
  organizationId: string | null;
  teamId: string | null;
  workspaceId: string | null;
}

export interface ReadinessFacts {
  teamIntent: "create" | "join" | null;
  membership: MembershipFacts | null;
  identity: "ok" | "conflict" | "missing";
  cancelled: boolean;
  claimed: boolean;
  authenticated: boolean;
}

export function resolveReadiness(facts: ReadinessFacts): Pick<OnboardingView, "status" | "code" | "message" | "steps" | "nextAction"> {
  if (facts.cancelled) {
    return {
      status: "failed",
      code: "cancelled",
      message: "This setup was cancelled. Run draft onboarding start --json with --team-name or --invite.",
      steps: [{ id: "setup", state: "blocked", detail: "cancelled" }],
    };
  }
  if (!facts.authenticated) {
    return {
      status: "action_required",
      code: "sign_in",
      message: "This setup is not signed in. Run draft onboarding resume --json. It prints a sign-in URL and a short code. Open the URL, have the person type the code, then run draft onboarding resume --json again. Do not ask them to paste a password or token into chat.",
      steps: [{ id: "account", state: "pending" }],
      nextAction: { action: "sign_in", command: ONBOARDING_RESUME_COMMAND },
    };
  }
  if (!facts.claimed) {
    return {
      status: "action_required",
      code: "claim_required",
      message: "Sign-in finished, but this setup is not attached to that account yet. Run draft onboarding resume --json as the account that should own it. If that account is wrong, run draft onboarding cancel --json and start again.",
      steps: [{ id: "account", state: "pending", detail: "choose the account that owns this setup" }],
      nextAction: { action: "claim", command: ONBOARDING_RESUME_COMMAND },
    };
  }

  const steps: OnboardingStep[] = [{ id: "account", state: "done" }];
  const membership = facts.membership;
  const hasTeam = Boolean(membership?.organizationId && membership.workspaceId);
  steps.push({ id: "team", state: hasTeam ? "done" : "pending" });

  if (!hasTeam) {
    if (facts.teamIntent === "join") {
      return {
        status: "action_required",
        code: "join_team",
        message: "The person is signed in. This setup is waiting to join the team on the invite. Run draft onboarding resume --json. Do not ask them to sign in again.",
        steps,
        nextAction: { action: "join_team", command: ONBOARDING_RESUME_COMMAND },
      };
    }
    if (facts.teamIntent === "create") {
      return {
        status: "action_required",
        code: "create_team",
        message: "The company name is already on this setup. Run draft onboarding resume --json once. That single step creates the company, a team named General, and a workspace with the company name. Do not ask for a team name, and do not create them as separate calls.",
        steps,
        nextAction: { action: "create_team", command: ONBOARDING_RESUME_COMMAND },
      };
    }
    return {
      status: "action_required",
      code: "select_team",
      message: COMPANY_NAME_MESSAGE,
      steps,
      nextAction: { action: "select_team", command: "draft onboarding start --json --team-name \"<agreed name>\"" },
    };
  }

  if (facts.identity === "conflict") {
    steps.push({ id: "identity", state: "blocked", detail: "confirmed email belongs to a different person" });
    return {
      status: "failed",
      code: "identity_conflict",
      message: "Setup cannot finish. The confirmed email belongs to a different person in this team. Do not retry. Ask the person which account to use, then run draft onboarding cancel --json and start again with that account.",
      steps,
    };
  }
  if (facts.identity === "missing") {
    steps.push({ id: "identity", state: "pending", detail: "confirmed email is not on this person's record yet" });
    return {
      status: "pending",
      code: "identity_pending",
      message: "The person is signed in and in a team, but their confirmed email is not on their person record yet. Run draft onboarding resume --json to sync it. Do not ask them to sign in again.",
      steps,
      nextAction: { action: "sync_identity", command: ONBOARDING_RESUME_COMMAND },
    };
  }
  steps.push({ id: "identity", state: "done" });
  return {
    status: "ready",
    code: "ready",
    message: "The company, a team named General, and the workspace are in place. They were created together from the one company name. Run draft onboarding resume --json once to mark setup finished. Do not create the company, team, or workspace again. Then continue the job you were asked to do. Ready does not mean a source is connected or a routine has run.",
    steps,
    nextAction: { action: "finish", command: ONBOARDING_RESUME_COMMAND },
  };
}
