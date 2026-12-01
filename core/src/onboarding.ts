// Shared onboarding words for the CLI and the web app.
// Ready means the account and company exist. It does not mean a routine ran.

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
  teamIntent: "create" | "join" | null;
  /** Set when this account already has a team, so clients do not start another setup. */
  workspaceId?: string;
}

export const ONBOARDING_RESUME_COMMAND = "draft onboarding resume --json";

/** The one name the web form collects. The team is always created as General. */
export const COMPANY_NAME_MESSAGE =
  "This account is signed in and has no company yet. Guess a company name from who this person is: their name, their email domain, and what they have said about their company. Show them that one name and wait until they agree or change it. Then send it once on draft onboarding start --json --team-name \"<agreed name>\". The flag is called --team-name, and the value is the company name. The web page asks for that same name under Company name. That one call creates the company, a team named General, and a workspace with the company name. Do not ask for a separate team name or workspace name, and do not create them as separate calls. To join an existing company, use --invite instead of --team-name. Do not ask them to sign in again.";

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
    message: COMPANY_NAME_MESSAGE,
    steps: [
      { id: "account", state: "done" },
      { id: "team", state: "pending" },
    ],
    nextAction: { action: "select_team", command: "draft onboarding start --json --team-name \"<agreed name>\"" },
    resumeCommand: ONBOARDING_RESUME_COMMAND,
    version: 0,
    teamIntent: null,
  };
}
