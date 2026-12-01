import {
  ONBOARDING_RESUME_COMMAND,
  type OnboardingOutcome,
  type OnboardingStep,
  type OnboardingView,
} from "draft-core/onboarding";

export interface MembershipFacts {
  organizationId: string | null;
  teamId: string | null;
  workspaceId: string | null;
}

export interface MeetingImportFacts {
  status: "not_started" | "running" | "ready" | "empty" | "failed";
  imported: number;
  errors: string[];
}

export interface ReadinessFacts {
  outcomes: OnboardingOutcome[] | null;
  teamIntent: "create" | "join" | null;
  membership: MembershipFacts | null;
  identity: "ok" | "conflict" | "missing";
  meetingConnection: { provider: "fireflies" | "granola"; status: "connected" | "pending" } | null;
  meetingImport: MeetingImportFacts | null;
  cancelled: boolean;
  claimed: boolean;
  authenticated: boolean;
}

export function resolveReadiness(facts: ReadinessFacts): Pick<OnboardingView, "status" | "code" | "message" | "steps" | "nextAction"> {
  if (facts.cancelled) {
    return {
      status: "failed",
      code: "cancelled",
      message: "This setup was cancelled. Run draft onboarding start --json with --outcome and either --team-name or --invite.",
      steps: [{ id: "setup", state: "blocked", detail: "cancelled" }],
    };
  }
  if (facts.outcomes === null) {
    return {
      status: "action_required",
      code: "choose_outcomes",
      message: "No job has been chosen yet. Run draft onboarding start --json with --outcome meeting-follow-ups, --outcome teammate-handoff, --outcome gtm-routine, or --no-outcome. Repeat --outcome for more than one job.",
      steps: [{ id: "outcomes", state: "pending" }],
      nextAction: { action: "choose_outcomes", command: "draft onboarding start --json --outcome meeting-follow-ups" },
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
        message: "The person is signed in. This setup is waiting to create the team. Run draft onboarding resume --json. Do not ask them to sign in again.",
        steps,
        nextAction: { action: "create_team", command: ONBOARDING_RESUME_COMMAND },
      };
    }
    return {
      status: "action_required",
      code: "select_team",
      message: "The person is signed in and has no team yet. Run draft onboarding start --json --team-name \"<name>\" or draft onboarding start --json --invite <token-or-url>, then draft onboarding resume --json. Do not ask them to sign in again.",
      steps,
      nextAction: { action: "select_team", command: "draft onboarding start --json --team-name \"<name>\"" },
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

  if (facts.outcomes.length === 0) {
    steps.push({ id: "outcomes", state: "done", detail: "none" });
    return {
      status: "ready",
      code: "ready",
      message: "Account and team are in place, and no first job was selected. Run draft onboarding resume --json once to mark setup finished. Then continue the job you were asked to do. Ready does not mean a routine has run.",
      steps,
      nextAction: { action: "finish", command: ONBOARDING_RESUME_COMMAND },
    };
  }

  steps.push({ id: "outcomes", state: "done", detail: facts.outcomes.join(",") });
  if (!facts.outcomes.includes("meeting-follow-ups")) {
    return {
      status: "ready",
      code: "ready",
      message: `Account and team are in place for ${facts.outcomes.join(", ")}. Run draft onboarding resume --json once to mark setup finished. Then continue that job. Ready does not mean a routine has run.`,
      steps,
      nextAction: { action: "finish", command: ONBOARDING_RESUME_COMMAND },
    };
  }

  if (!facts.meetingConnection) {
    steps.push({ id: "meetings", state: "pending", detail: "connect Fireflies or Granola" });
    return {
      status: "action_required",
      code: "connect_provider",
      message: "Meeting follow-ups still need a meeting source. Run draft connections connect --provider fireflies --json or draft connections connect --provider granola --json. Fireflies needs a terminal the person can use. The command prints the link or prompt. Do not ask them to paste an API key into chat. Then run draft onboarding status --json.",
      steps,
      nextAction: { action: "connect_provider", provider: "fireflies", command: "draft connections connect --provider fireflies --json" },
    };
  }
  if (facts.meetingConnection.status === "pending") {
    steps.push({ id: "meetings", state: "pending", detail: `${facts.meetingConnection.provider} is waiting for its first event` });
    return {
      status: "pending",
      code: "provider_pending",
      message: `${facts.meetingConnection.provider} is connected and waiting for its first event. Do not start another connection. Run draft onboarding status --json after a meeting arrives.`,
      steps,
    };
  }

  const imported = facts.meetingImport;
  if (!imported || imported.status === "not_started") {
    steps.push({ id: "meetings", state: "pending", detail: "import up to five recent meetings" });
    return {
      status: "action_required",
      code: "import_meetings",
      message: "A meeting source is connected. Run draft onboarding resume --json to import up to five recent meetings.",
      steps,
      nextAction: { action: "import_meetings", command: ONBOARDING_RESUME_COMMAND },
    };
  }
  if (imported.status === "running") {
    steps.push({ id: "meetings", state: "pending", detail: "import in progress" });
    return {
      status: "pending",
      code: "import_running",
      message: "Meeting import is already running. Wait, then run draft onboarding status --json. Do not start a second import.",
      steps,
      nextAction: { action: "import_meetings", command: ONBOARDING_RESUME_COMMAND },
    };
  }
  if (imported.status === "failed") {
    const reason = imported.errors[0] ?? "import failed";
    steps.push({ id: "meetings", state: "blocked", detail: reason });
    return {
      status: "failed",
      code: "import_failed",
      message: `Meeting import failed: ${reason}. Run draft onboarding resume --json to try again.`,
      steps,
      nextAction: { action: "import_meetings", command: ONBOARDING_RESUME_COMMAND },
    };
  }
  const empty = imported.status === "empty";
  steps.push({
    id: "meetings",
    state: "done",
    detail: empty ? "no accessible meetings" : `${imported.imported} imported`,
  });
  return {
    status: "ready",
    code: "ready",
    message: empty
      ? "Account, team, and meeting source are ready, and no accessible meetings were found. That is a finished prerequisite. Run draft onboarding resume --json once to mark setup finished. Do not import again unless the person connects a different source. Ready does not mean a follow-up was sent."
      : `Account, team, and meeting source are ready. ${imported.imported} recent meeting${imported.imported === 1 ? "" : "s"} imported. Run draft onboarding resume --json once to mark setup finished. Ready does not mean a follow-up was sent. Continue meeting follow-ups.`,
    steps,
    nextAction: { action: "finish", command: ONBOARDING_RESUME_COMMAND },
  };
}
