import type { SupabaseClient } from "@supabase/supabase-js";
import { withAuth } from "../auth/withAuth";
import { assertWorkspaceAccess } from "../auth/workspace-access";
import { createGoogleOAuthSession, getGoogleOAuthSession } from "../auth/google-oauth-state-store";
import { googleOAuthSettings } from "../config";
import { serviceClient } from "../db/client";
import { buildGoogleAuthUrl, CALENDAR_EVENTS_SCOPE, DRIVE_SCOPE, generatePkcePair } from "../connections/google/oauth";
import { recordRouteError } from "../errors/route-error";

type CreateSessionRequest = Bun.BunRequest<"/workspaces/:id/google/connect-sessions">;
type PollSessionRequest = Bun.BunRequest<"/workspaces/:id/google/connect-sessions/:code">;

export interface GoogleConnectDependencies {
  settings: typeof googleOAuthSettings;
  db: SupabaseClient;
}

const defaultDependencies: GoogleConnectDependencies = { settings: googleOAuthSettings, db: serviceClient };

export async function createGoogleConnectSession(
  workspaceId: string,
  userId: string,
  deps: GoogleConnectDependencies = defaultDependencies,
): Promise<Response> {
  const settings = deps.settings();
  if (!settings) return Response.json({ error: "google_oauth_not_configured" }, { status: 503 });

  // A degraded connection may connect again to fix an expired grant, and a
  // person who lacks a Google product (or one product's scope) may connect again to add it.
  const { data: existing, error: existingError } = await deps.db
    .from("connections")
    .select("provider, config_json")
    .eq("workspace_id", workspaceId)
    .in("provider", ["gmail", "google_drive", "google_calendar"])
    .eq("connected_by_user_id", userId)
    .eq("status", "active");
  if (existingError) {
    recordRouteError({ workspaceId, operation: "auth", errorCode: "google_connect_lookup_failed", error: existingError });
    return Response.json({ error: "lookup_failed" }, { status: 500 });
  }
  const requiredScope: Record<string, string | undefined> = { google_drive: DRIVE_SCOPE, google_calendar: CALENDAR_EVENTS_SCOPE };
  const activeProviders = new Set(
    ((existing ?? []) as Array<{ provider: string; config_json?: { scopes?: string[] } }>)
      .filter((row) => {
        const scope = requiredScope[row.provider];
        return !scope || !Array.isArray(row.config_json?.scopes) || row.config_json.scopes.includes(scope);
      })
      .map((row) => row.provider),
  );
  if (activeProviders.has("gmail") && activeProviders.has("google_drive") && activeProviders.has("google_calendar")) {
    return Response.json({ error: "google_already_connected" }, { status: 409 });
  }

  // The sign-in email is only a hint: the connected mailbox may differ.
  const { data: user } = await deps.db
    .from("users")
    .select("email")
    .eq("id", userId)
    .maybeSingle<{ email: string | null }>();

  const { verifier, challenge } = generatePkcePair();
  const state = createGoogleOAuthSession(workspaceId, userId, verifier);
  return Response.json({
    code: state,
    authUrl: buildGoogleAuthUrl(settings, { state, codeChallenge: challenge, loginHint: user?.email }),
  });
}

// Authenticated, workspace-scoped and user-scoped: a leaked code alone cannot read status.
export function pollGoogleConnectSession(workspaceId: string, userId: string, code: string): Response {
  const session = getGoogleOAuthSession(code);
  if (session.status === "expired_or_unknown") {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  if (session.workspaceId !== workspaceId || session.userId !== userId) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  if (session.status === "pending") return Response.json({ status: "pending" });
  return Response.json({
    status: session.status,
    errorCode: session.errorCode,
    errorMessage: session.errorMessage,
  });
}

export const createPOST = withAuth<CreateSessionRequest>(async (req, caller) => {
  const denied = await assertWorkspaceAccess(req.params.id, caller.userId);
  if (denied) return denied;
  return createGoogleConnectSession(req.params.id, caller.userId);
});

export const pollGET = withAuth<PollSessionRequest>(async (req, caller) => {
  const denied = await assertWorkspaceAccess(req.params.id, caller.userId);
  if (denied) return denied;
  return pollGoogleConnectSession(req.params.id, caller.userId, req.params.code);
});
