import type { SupabaseClient } from "@supabase/supabase-js";
import { googleOAuthSettings, type GoogleOAuthSettings } from "../../config";
import { CredentialError, resolveProviderCredentialById } from "../../credentials/resolve-provider-credential";
import { recordError } from "../../errors/record-error";
import { CALENDAR_EVENTS_SCOPE, GoogleOAuthError, refreshGoogleAccessToken } from "../google/oauth";
import { createCalendarApi, type CalendarApi } from "./api";

export type CalendarAccessFailureCode = "calendar_not_connected" | "google_reconnect_required" | "google_oauth_not_configured";

export type CalendarAccess =
  /** accessToken is for the write client only. Never log it or put it in a result. */
  | { ok: true; api: CalendarApi; accessToken: string }
  | { ok: false; code: CalendarAccessFailureCode; message: string };

export interface CalendarAccessDependencies {
  settings?: () => GoogleOAuthSettings | null;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const NOT_CONNECTED_MESSAGE = "Connect Google to let your agent use your calendar: draft connections connect --provider google";
const RECONNECT_MESSAGE = "Reconnect Google";

// Uses only the person's own Google login, so a caller can never reach a teammate's calendar.
// The access token lives only in the returned client; it is never stored.
export async function calendarAccessFor(
  client: SupabaseClient,
  workspaceId: string,
  userId: string,
  deps: CalendarAccessDependencies = {},
): Promise<CalendarAccess> {
  const { data, error } = await client
    .from("connections")
    .select("id, credential_id, status, config_json")
    .eq("workspace_id", workspaceId)
    .eq("provider", "google_calendar")
    .eq("connected_by_user_id", userId)
    .in("status", ["active", "degraded"])
    .limit(1);
  if (error) throw error;
  const connection = ((data ?? []) as Array<{ id: string; credential_id: string | null; status: string; config_json?: { scopes?: string[] } }>)[0];
  if (!connection) return { ok: false, code: "calendar_not_connected", message: NOT_CONNECTED_MESSAGE };
  if (Array.isArray(connection.config_json?.scopes) && !connection.config_json.scopes.includes(CALENDAR_EVENTS_SCOPE)) {
    return { ok: false, code: "google_reconnect_required", message: RECONNECT_MESSAGE };
  }

  const settings = (deps.settings ?? googleOAuthSettings)();
  if (!settings) return { ok: false, code: "google_oauth_not_configured", message: "Google sign-in is not set up on this Draft server." };

  const now = deps.now ?? (() => new Date());
  const markDegraded = async (reason: string, cause?: unknown) => {
    const wasActive = connection.status === "active";
    const { error: updateError } = await client
      .from("connections")
      .update({ status: "degraded", last_error_at: now().toISOString() })
      .eq("id", connection.id)
      .in("status", ["active", "degraded"]);
    if (updateError) throw updateError;
    if (wasActive) {
      await recordError({
        client, workspaceId, connectionId: connection.id, operation: "auth", code: "calendar_access_degraded",
        message: "Google Calendar access needs a Google reconnect", detail: { reason }, error: cause,
      });
    }
    return { ok: false as const, code: "google_reconnect_required" as const, message: RECONNECT_MESSAGE };
  };

  if (!connection.credential_id) return markDegraded("missing_credential");

  let refreshToken: string;
  try {
    refreshToken = (await resolveProviderCredentialById(workspaceId, "google_calendar", connection.credential_id, client)).refresh_token;
  } catch (cause) {
    if (cause instanceof CredentialError) return markDegraded("credential_unusable", cause);
    throw cause;
  }

  let accessToken: string;
  try {
    accessToken = (await refreshGoogleAccessToken(settings, refreshToken, deps.fetchImpl ?? fetch)).accessToken;
  } catch (cause) {
    if (cause instanceof GoogleOAuthError && cause.code === "invalid_grant") return markDegraded("invalid_grant", cause);
    throw cause;
  }

  if (connection.status === "degraded") {
    const { error: updateError } = await client
      .from("connections")
      .update({ status: "active", last_success_at: now().toISOString() })
      .eq("id", connection.id)
      .eq("status", "degraded");
    if (updateError) throw updateError;
  }

  return { ok: true, api: createCalendarApi(accessToken, deps.fetchImpl ?? fetch), accessToken };
}
