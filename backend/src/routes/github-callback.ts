import {
  getInstallCodeVerifier,
  getInstallSession,
  isOfferedInstallation,
  markSentToInstall,
  offerInstallations,
  resolveInstallSession,
  wasSentToInstall,
} from "../auth/github-install-store";
import { githubClient } from "../connections/github/client-instance";
import { GithubClientError } from "../connections/github/client";
import { authorizeUrl, listUserInstallations, type UserInstallations } from "../connections/github/user-auth";
import { githubOAuthSettings, loadConfig, type GithubOAuthSettings } from "../config";
import { upsertConnection } from "../ingestion/upsert-source-item";
import { serviceClient } from "../db/client";
import { recordRouteError } from "../errors/route-error";
import { recordGithubInstaller } from "../people/github-installer";
import { choicePageResponse, oauthResultResponse } from "./oauth-result-page";

const CALLBACK_PATH = "/workspaces/github/callback";

const failedPage = (message: string, status = 200) =>
  oauthResultResponse({
    kind: "error",
    heading: "GitHub was not connected",
    message,
    next: { heading: "What to do", message: "Return to Draft and try connecting again from Connections." },
  }, status);

const OWNER_APPROVAL_MESSAGE =
  "This GitHub organization requires owner approval — ask your org owner to install the app, then click Connect GitHub again.";
const INSTALLATION_CONFLICT_CODE = "github_installation_conflict";
const INSTALLATION_CONFLICT_MESSAGE =
  "A GitHub installation is already connected to this workspace. Disconnect GitHub first, then try again.";
const WORKSPACE_GITHUB_INDEX = "connections_one_live_github_per_workspace";
const INSTALLATION_GITHUB_INDEX = "connections_github_installation_unique";
const CLAIMED_MESSAGE = "This GitHub account is already connected to another Draft workspace. Disconnect it there first.";

function isUniqueViolation(error: unknown, index: string): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
  if (candidate.code !== "23505") return false;
  return [candidate.message, candidate.details].some((value) =>
    typeof value === "string" && value.includes(index)
  );
}

function installationConflict(code: string): Response {
  resolveInstallSession(code, {
    status: "error",
    errorCode: INSTALLATION_CONFLICT_CODE,
    errorMessage: INSTALLATION_CONFLICT_MESSAGE,
  });
  return failedPage(INSTALLATION_CONFLICT_MESSAGE);
}

type PendingSession = { workspaceId: string; userId?: string };

export interface GithubCallbackDependencies {
  oauthSettings: () => GithubOAuthSettings | null;
  listUserInstallations: typeof listUserInstallations;
  describeRequest: (session: PendingSession) => Promise<{ workspace: string; requester: string }>;
}

async function describeRequest(session: PendingSession): Promise<{ workspace: string; requester: string }> {
  const [workspace, user] = await Promise.all([
    serviceClient.from("workspaces").select("name").eq("id", session.workspaceId).maybeSingle(),
    serviceClient.from("users").select("email").eq("id", session.userId ?? "").maybeSingle(),
  ]);
  if (workspace.error) throw workspace.error;
  if (user.error) throw user.error;
  return {
    workspace: (workspace.data as { name?: string } | null)?.name ?? "your workspace",
    requester: (user.data as { email?: string } | null)?.email ?? "a Draft user",
  };
}

const defaultDependencies: GithubCallbackDependencies = {
  oauthSettings: githubOAuthSettings,
  listUserInstallations,
  describeRequest,
};

const installPageUrl = (state: string) =>
  `https://github.com/apps/${loadConfig().githubAppSlug}/installations/new?state=${state}`;

const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

const redirectUri = () => `${loadConfig().apiBaseUrl}${CALLBACK_PATH}`;

function blockedMessage(found: UserInstallations): string | undefined {
  const parts: string[] = [];
  if (found.needsAdmin.length) {
    parts.push(`Only an organization admin can connect ${found.needsAdmin.join(", ")}. Ask an admin to connect it from Draft.`);
  }
  if (found.needsPermission.length) {
    parts.push(`An admin of ${found.needsPermission.join(", ")} must first approve the Draft app's new permission in GitHub.`);
  }
  return parts.length ? parts.join(" ") : undefined;
}

// The person is back from signing in to GitHub: offer the installations they may connect.
async function offerConnections(
  state: string,
  oauthCode: string,
  session: PendingSession,
  settings: GithubOAuthSettings,
  deps: GithubCallbackDependencies,
): Promise<Response> {
  try {
    const found = await deps.listUserInstallations(settings, {
      code: oauthCode,
      redirectUri: redirectUri(),
      codeVerifier: getInstallCodeVerifier(state)!,
    });
    const blocked = blockedMessage(found);
    if (found.connectable.length === 0 && !blocked) {
      if (!wasSentToInstall(state)) {
        markSentToInstall(state);
        return redirect(installPageUrl(state));
      }
      const message = "GitHub shows no installation of Draft that you can connect.";
      resolveInstallSession(state, { status: "error", errorCode: "github_no_installation", errorMessage: message });
      return failedPage(message);
    }
    const { workspace, requester } = await deps.describeRequest(session);
    const token = offerInstallations(state, found.connectable.map((installation) => installation.id));
    return choicePageResponse({
      heading: "Connect GitHub",
      message: `Draft workspace ${workspace} will get access to the repositories Draft can reach in the account you pick. Requested by ${requester}. If you did not start this, close this tab.`,
      action: CALLBACK_PATH,
      choices: found.connectable.map((installation) => ({
        label: `Connect ${installation.accountLogin}`,
        fields: { state, token, installation_id: installation.id },
      })),
      ...(blocked ? { note: blocked } : {}),
      link: { label: "Install on another account", href: installPageUrl(state) },
    });
  } catch (error) {
    const message = "Something went wrong connecting GitHub.";
    resolveInstallSession(state, { status: "error", errorMessage: message });
    recordRouteError({ workspaceId: session.workspaceId, operation: "ingestion", errorCode: "github_callback_failed", error });
    return failedPage(message);
  }
}

// The App's Callback URL and Setup URL. Unauthenticated (a plain browser redirect from GitHub),
// and installation_id is spoofable, so with sign-in configured it is never trusted from the URL.
export async function handleGithubCallback(
  request: Request,
  deps: GithubCallbackDependencies = defaultDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  const installationId = url.searchParams.get("installation_id");
  const setupAction = url.searchParams.get("setup_action");
  const oauthCode = url.searchParams.get("code");
  const code = url.searchParams.get("state");

  if (!code) return failedPage("This link is missing its state.", 400);

  const session = getInstallSession(code);
  if (session.status !== "pending") return failedPage("This install link has expired or was already used.");

  const settings = deps.oauthSettings();
  if (settings && !setupAction) {
    if (oauthCode) return offerConnections(code, oauthCode, session, settings, deps);
    const message = "GitHub access was not granted.";
    resolveInstallSession(code, { status: "error", errorCode: "github_access_denied", errorMessage: message });
    return failedPage(message);
  }

  if (setupAction !== "install" && setupAction !== "update") {
    // "update" is GitHub's redirect when the App is already installed.
    // "request" (pending owner approval) has no durable installation_id to
    // bind, so v1 does not support auto-completing it.
    resolveInstallSession(code, { status: "error", errorCode: "github_owner_approval_required", errorMessage: OWNER_APPROVAL_MESSAGE });
    return failedPage(OWNER_APPROVAL_MESSAGE);
  }

  // Back from the install page: sign in again so GitHub, not this URL, says what may be connected.
  if (settings) {
    markSentToInstall(code);
    return redirect(authorizeUrl(settings, { state: code, redirectUri: redirectUri(), codeVerifier: getInstallCodeVerifier(code)! }));
  }

  if (!installationId) {
    resolveInstallSession(code, { status: "error", errorMessage: "GitHub did not send an installation id." });
    return failedPage("Missing installation id.");
  }

  return attachInstallation(code, installationId, session);
}

export const GET = (request: Request) => handleGithubCallback(request);

// The person picked an installation on the page above.
export async function POST(request: Request): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const code = String(form?.get("state") ?? "");
  const token = String(form?.get("token") ?? "");
  const installationId = String(form?.get("installation_id") ?? "");

  const session = getInstallSession(code);
  if (session.status !== "pending" || !isOfferedInstallation(code, token, installationId)) {
    return failedPage("This install link has expired or was already used.", 400);
  }
  return attachInstallation(code, installationId, session);
}

async function attachInstallation(code: string, installationId: string, session: PendingSession): Promise<Response> {
  try {
    const { data: existing, error: existingError } = await serviceClient
      .from("connections")
      .select("connection_key")
      .eq("workspace_id", session.workspaceId)
      .eq("provider", "github")
      .neq("status", "revoked")
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing && existing.connection_key !== installationId) {
      return installationConflict(code);
    }

    const installation = await githubClient.verifyInstallation(installationId);

    const connection = await upsertConnection(serviceClient, {
      workspace_id: session.workspaceId,
      provider: "github",
      connection_key: installationId,
      status: "active",
      display_name: installation.accountLogin,
      external_account_id: String(installation.accountId),
      credential_id: null,
      connected_by_user_id: session.userId ?? null,
    });

    // An organization install names the company, not the person who clicked Connect.
    if (installation.accountType === "User" && session.userId) {
      try {
        await recordGithubInstaller(serviceClient, {
          workspaceId: session.workspaceId,
          userId: session.userId,
          login: installation.accountLogin,
          connectionId: connection.id,
        });
      } catch (error) {
        recordRouteError({
          workspaceId: session.workspaceId,
          operation: "ingestion",
          errorCode: "github_identity_failed",
          error,
        });
      }
    }

    resolveInstallSession(code, { status: "connected" });
    return oauthResultResponse({
      kind: "success",
      heading: "GitHub connected",
      message: "GitHub connected. You can return to Draft now.",
    });
  } catch (error) {
    if (isUniqueViolation(error, WORKSPACE_GITHUB_INDEX)) {
      return installationConflict(code);
    }
    if (isUniqueViolation(error, INSTALLATION_GITHUB_INDEX)) {
      resolveInstallSession(code, { status: "error", errorCode: "github_installation_claimed", errorMessage: CLAIMED_MESSAGE });
      return failedPage(CLAIMED_MESSAGE);
    }
    const message =
      error instanceof GithubClientError
        ? "Could not verify this GitHub installation."
        : "Something went wrong connecting GitHub.";
    resolveInstallSession(code, { status: "error", errorMessage: message });
    recordRouteError({
      workspaceId: session.workspaceId,
      operation: "ingestion",
      errorCode: "github_callback_failed",
      error,
    });
    return failedPage(message);
  }
}
