import { readCliAuthState, writeCliAuthState, type AuthState } from "draft-core/auth-state";
import { alreadyOnboardedView, isOnboardingOutcome, needsTeamView, type OnboardingView } from "draft-core/onboarding";
import { refreshIdentity } from "../cloud-client.ts";
import { clearLocalOnboarding, readLocalOnboarding, writeLocalOnboarding, type LocalOnboarding } from "../onboarding-file.ts";
import { getCliRuntimeConfig } from "../runtime-config.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { red } from "../utils/output.ts";

type Verb = "start" | "status" | "resume" | "cancel";

export function onboardingHelp(): string {
  return `Usage: draft onboarding <start|status|resume|cancel> [flags]

Sets up a hosted Draft account from the terminal and keeps the same progress
when you continue in the browser. Ready means the account, team and selected
prerequisites are in place. It does not mean a routine has run.

If this account is already signed in and already in a team, status and start
return already_onboarded and do not open another setup. A signed-in account
with no team returns select_team.

With --json, follow the message field. It says what is true and the exact
next command. The exit code does not.

Flags:
  --json                         Print one JSON object
  --outcome <name>               Repeatable. meeting-follow-ups, teammate-handoff, or gtm-routine
  --no-outcome                   Finish account and team access without a first outcome
  --team-name <name>             Create a team with this name
  --invite <token-or-url>        Join the team this invite opens
  --reissue                      Ask for a new sign-in link

Examples:
  draft onboarding start --json --outcome meeting-follow-ups --team-name "Acme"
  draft onboarding status --json
  draft onboarding resume --json
  draft onboarding cancel --json
`;
}

interface Parsed {
  verb: Verb;
  json: boolean;
  outcomes: string[];
  noOutcome: boolean;
  teamName: string | null;
  invite: string | null;
  reissue: boolean;
  error?: string;
}

function parse(args: string[]): Parsed {
  const parsed: Parsed = { verb: "status", json: false, outcomes: [], noOutcome: false, teamName: null, invite: null, reissue: false };
  const verb = args[0];
  if (verb !== "start" && verb !== "status" && verb !== "resume" && verb !== "cancel") {
    return { ...parsed, error: "expected start, status, resume or cancel" };
  }
  parsed.verb = verb;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") parsed.json = true;
    else if (arg === "--no-outcome") parsed.noOutcome = true;
    else if (arg === "--reissue") parsed.reissue = true;
    else if (arg === "--outcome") parsed.outcomes.push(args[++i] ?? "");
    else if (arg === "--team-name") parsed.teamName = args[++i] ?? "";
    else if (arg === "--invite") parsed.invite = args[++i] ?? "";
    else return { ...parsed, error: `unexpected argument: ${arg}` };
  }
  if (parsed.outcomes.some((outcome) => !isOnboardingOutcome(outcome))) return { ...parsed, error: "unknown --outcome" };
  if (parsed.noOutcome && parsed.outcomes.length) return { ...parsed, error: "use --no-outcome or --outcome, not both" };
  if (parsed.teamName && parsed.invite) return { ...parsed, error: "use --team-name or --invite, not both" };
  if (!parsed.teamName && parsed.verb === "start" && args.includes("--team-name")) return { ...parsed, error: "--team-name needs a value" };
  return parsed;
}

function fail(json: boolean, code: string, message: string, exit = EXIT_OPERATIONAL_ERROR): number {
  if (json) printJsonLine(errorPayload(code, message));
  else console.error(red(`draft onboarding: ${message}`));
  return exit;
}

async function api(path: string, init: RequestInit, local: LocalOnboarding | null): Promise<Response> {
  const config = getCliRuntimeConfig();
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  const token = readCliAuthState()?.access_token;
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (local?.capability) headers.set("x-draft-onboarding-capability", local.capability);
  return fetch(`${config.apiBaseUrl}${path}`, { ...init, headers });
}

function remember(local: LocalOnboarding | null, body: OnboardingView & { continuationUrl?: string }): LocalOnboarding | null {
  if (!body.setupId) {
    if (body.code === "already_onboarded") clearLocalOnboarding();
    return null;
  }
  const next: LocalOnboarding = {
    setupId: body.setupId,
    capability: local?.capability ?? null,
    pairingCode: local?.pairingCode ?? null,
    pairingExpiresAt: local?.pairingExpiresAt ?? null,
  };
  if (body.continuationUrl) {
    const token = new URL(body.continuationUrl).searchParams.get("token");
    if (token) next.capability = token;
  }
  const url = body.nextAction?.url;
  if (url) {
    const code = new URL(url).searchParams.get("code");
    if (code) {
      next.pairingCode = code;
      next.pairingExpiresAt = body.nextAction?.expiresAt ?? null;
    }
  }
  writeLocalOnboarding(next);
  return next;
}

async function pollPairing(local: LocalOnboarding): Promise<void> {
  if (!local.pairingCode) return;
  if (local.pairingExpiresAt && new Date(local.pairingExpiresAt).getTime() <= Date.now()) return;
  const config = getCliRuntimeConfig();
  const response = await fetch(`${config.apiBaseUrl}/link/${encodeURIComponent(local.pairingCode)}`);
  if (response.status === 204 || response.status === 404) return;
  if (!response.ok) return;
  const tokens = await response.json() as { access_token?: string; refresh_token?: string; expires_at?: number };
  if (!tokens.access_token || !tokens.refresh_token) return;
  const auth: AuthState = {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: tokens.expires_at ?? Math.floor(Date.now() / 1000) + 3600,
    organization_id: null,
    team_id: null,
    workspace_id: null,
    identity_resolved: false,
    onboarding_completed_at: null,
  };
  writeCliAuthState(auth);
  await refreshIdentity();
  local.pairingCode = null;
  local.pairingExpiresAt = null;
  writeLocalOnboarding(local);
}

function emit(json: boolean, body: OnboardingView): number {
  if (json) printJsonLine(body);
  else printHuman(body);
  return body.status === "failed" ? EXIT_OPERATIONAL_ERROR : EXIT_SUCCESS;
}

type AccountLookup =
  | { kind: "setup"; view: OnboardingView }
  | { kind: "account"; view: OnboardingView }
  | { kind: "error"; code: string; message: string };

/** A signed-in account with no local setup file. Active server setup wins, then an existing team. */
async function accountState(): Promise<AccountLookup | null> {
  if (!readCliAuthState()?.access_token) return null;
  const response = await api("/onboarding/current", { method: "GET" }, null);
  const payload = await response.json().catch(() => ({})) as OnboardingView & { error?: string; message?: string };
  if (response.ok && payload.setupId) return { kind: "setup", view: payload };
  if (response.ok) return { kind: "account", view: payload };
  if (response.status !== 404) {
    return { kind: "error", code: payload.error ?? "request_failed", message: payload.message ?? "Could not read onboarding." };
  }
  const identity = await refreshIdentity();
  if (!identity.ok) {
    if (identity.code === "not_authenticated") return null;
    return { kind: "error", code: identity.code, message: "Could not read this account." };
  }
  if (identity.identity.workspace_id) return { kind: "account", view: alreadyOnboardedView(identity.identity.workspace_id) };
  return { kind: "account", view: needsTeamView() };
}

function printHuman(body: OnboardingView & { continuationUrl?: string }): void {
  console.log(`${body.status} (${body.code})`);
  if (body.message) console.log(body.message);
  if (body.continuationUrl) console.log(`Open this once to continue in the browser: ${body.continuationUrl}`);
  if (body.nextAction?.url) console.log(`Sign in: ${body.nextAction.url}`);
  if (body.nextAction?.confirmCode) console.log(`Type this code on the page: ${body.nextAction.confirmCode}`);
  if (body.nextAction?.command) console.log(`Next: ${body.nextAction.command}`);
}

export async function runOnboarding(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stdout.write(onboardingHelp());
    return EXIT_SUCCESS;
  }
  const parsed = parse(args);
  const json = parsed.json;
  if (parsed.error) return fail(json, "invalid_usage", parsed.error, EXIT_USAGE_ERROR);
  try {
    getCliRuntimeConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : "configuration_unavailable";
    return fail(json, "configuration_unavailable", message);
  }

  let local = readLocalOnboarding();
  if (parsed.verb === "resume" && local) await pollPairing(local);
  local = readLocalOnboarding();

  if (!local && parsed.verb !== "start") {
    const account = await accountState();
    if (!account) return fail(json, "no_setup", "No setup is in progress on this machine, and this command is not signed in. Run draft onboarding start --json.");
    if (account.kind === "error") return fail(json, account.code, account.message);
    if (account.kind === "account") return emit(json, account.view);
    if (parsed.verb === "status") {
      remember(null, account.view);
      return emit(json, account.view);
    }
    local = { setupId: account.view.setupId, capability: null, pairingCode: null, pairingExpiresAt: null };
  }

  const path = parsed.verb === "start" ? "/onboarding/start"
    : parsed.verb === "status" ? (local ? `/onboarding/${local.setupId}` : "")
    : parsed.verb === "cancel" ? (local ? `/onboarding/${local.setupId}/cancel` : "")
    : (local ? `/onboarding/${local.setupId}/resume` : "");
  if (!path) return fail(json, "no_setup", "No setup is in progress on this machine, and this command is not signed in. Run draft onboarding start --json.");

  const body = parsed.verb === "start"
    ? { setupId: local?.setupId, outcomes: parsed.outcomes, noOutcome: parsed.noOutcome, teamName: parsed.teamName, invite: parsed.invite }
    : parsed.verb === "resume" ? { reissue: parsed.reissue } : {};
  const response = await api(path, { method: parsed.verb === "status" ? "GET" : "POST", body: parsed.verb === "status" ? undefined : JSON.stringify(body) }, local);
  const payload = await response.json().catch(() => ({})) as OnboardingView & { continuationUrl?: string; error?: string; message?: string };
  if (!response.ok || payload.error) {
    return fail(json, payload.error ?? "request_failed", payload.message ?? "Could not update onboarding.");
  }
  remember(local, payload);
  return emit(json, payload);
}
