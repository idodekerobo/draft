// Shared onboarding words for the CLI and the web app.
// Ready means the prerequisites are true. It does not mean a routine ran.

export const ONBOARDING_OUTCOMES = ["meeting-follow-ups", "teammate-handoff", "gtm-routine"] as const;
export type OnboardingOutcome = (typeof ONBOARDING_OUTCOMES)[number];

export type OnboardingProgress = "ready" | "action_required" | "pending" | "failed";

export interface OnboardingStep {
  id: string;
  state: "done" | "pending" | "blocked";
  detail?: string;
}

export interface OnboardingNextAction {
  action: string;
  command?: string;
  url?: string;
  confirmCode?: string;
  expiresAt?: string;
  provider?: string;
}

export interface OnboardingView {
  setupId: string;
  status: OnboardingProgress;
  code: string;
  /** What is true, and the exact next command. Written for an agent that cannot see this repo. */
  message: string;
  steps: OnboardingStep[];
  nextAction?: OnboardingNextAction;
  resumeCommand: string;
  version: number;
  outcomes: OnboardingOutcome[] | null;
  teamIntent: "create" | "join" | null;
  /** Set when this account already has a team, so clients do not start another setup. */
  workspaceId?: string;
}

export const ONBOARDING_RESUME_COMMAND = "draft onboarding resume --json";

/** An account that already has a team. Clients must not open another setup. */
export function alreadyOnboardedView(workspaceId: string): OnboardingView {
  return {
    setupId: "",
    status: "ready",
    code: "already_onboarded",
    message: `This account is already signed in and already in a team. Workspace: ${workspaceId}. Do not run draft onboarding start, do not create or join another team, and do not ask the person to sign in again. Continue the job you were asked to do. Confirm with draft auth whoami --json.`,
    steps: [
      { id: "account", state: "done" },
      { id: "team", state: "done", detail: workspaceId },
    ],
    resumeCommand: "draft auth whoami --json",
    version: 0,
    outcomes: null,
    teamIntent: null,
    workspaceId,
  };
}

/** Signed in, but this account is not in a team yet. */
export function needsTeamView(): OnboardingView {
  return {
    setupId: "",
    status: "action_required",
    code: "select_team",
    message: "This account is already signed in and is not in a team yet. Do not ask the person to sign in again. Run draft onboarding start --json --team-name \"<name>\" or draft onboarding start --json --invite <token-or-url>.",
    steps: [
      { id: "account", state: "done" },
      { id: "team", state: "pending" },
    ],
    nextAction: { action: "select_team", command: 'draft onboarding start --json --team-name "<name>"' },
    resumeCommand: ONBOARDING_RESUME_COMMAND,
    version: 0,
    outcomes: null,
    teamIntent: null,
  };
}

export function isOnboardingOutcome(value: string): value is OnboardingOutcome {
  return (ONBOARDING_OUTCOMES as readonly string[]).includes(value);
}
