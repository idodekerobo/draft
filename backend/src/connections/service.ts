import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ROUTINE_TRIGGERS } from "draft-core/routines";
import { HOSTED_CONNECTION_PROVIDERS, type HostedConnectionProvider } from "draft-core/integrations/hosted-connections";
import { CALENDAR_EVENTS_SCOPE, DRIVE_SCOPE } from "./google/oauth";
import { loadConfig } from "../config";

type ConnectionMetadata = {
  provider: string;
  label: string;
  ingests: string;
  abilities: readonly string[];
};
const CONNECTION_METADATA_BY_PROVIDER = {
  github: { provider: "github", label: "GitHub", ingests: "pull requests and commits", abilities: ["A routine can read repos, or open pull requests in them"] },
  slack: { provider: "slack", label: "Slack", ingests: "messages in the channels you pick", abilities: ["A routine can post in channels", "A routine can message teammates"] },
  linear: { provider: "linear", label: "Linear", ingests: "issues, comments and projects", abilities: [] },
  fireflies: { provider: "fireflies", label: "Fireflies", ingests: "meeting transcripts and summaries", abilities: [] },
  granola: { provider: "granola", label: "Granola", ingests: "meeting notes", abilities: [] },
  google: { provider: "google", label: "Google", ingests: "nothing from Gmail or Google Calendar: your agent reads them only when you ask. Google Drive is listed separately", abilities: ["A routine can read its owner's Gmail"] },
  "claude-code": { provider: "claude_session", label: "Claude Code", ingests: "summaries of captured Claude Code sessions", abilities: [] },
} as const satisfies Record<HostedConnectionProvider, ConnectionMetadata>;

/** The providers a workspace can connect, what each brings in, and what it lets a routine do. */
export const INTEGRATIONS = HOSTED_CONNECTION_PROVIDERS.map((cliName) => ({
  ...CONNECTION_METADATA_BY_PROVIDER[cliName],
  cliName,
}));
export type IntegrationProvider = (typeof INTEGRATIONS)[number]["provider"];
export const INTEGRATION_PROVIDERS = INTEGRATIONS.map((entry) => entry.provider) as [IntegrationProvider, ...IntegrationProvider[]];

const LIVE = new Set(["active", "degraded"]);
// Google's connection rows are per product ("gmail", "google_drive", "google_calendar"); only the caller's own count for "google".
const connectionProviders = (provider: IntegrationProvider) => (provider === "google" ? ["gmail", "google_drive", "google_calendar"] : [provider]);

/** Where a connection's data goes: the shared company context, or only the person who connected it. */
export const connectionDestination = (provider: string): "company_context" | "only_you" =>
  provider === "google" || provider === "gmail" ? "only_you" : "company_context";
const REQUEST_TTL_MS = 15 * 60_000;
const MAX_OPEN_REQUESTS = 10;

export interface Integration {
  provider: IntegrationProvider | "google_drive" | "google_calendar";
  label: string;
  /** "pending": saved, waiting for the provider's first event (Fireflies and Granola wait for a webhook). */
  status: "connected" | "pending" | "needs_reconnect" | "not_connected";
  /** True when the caller's own account is one of the live connections. */
  connectedByYou: boolean;
  ingests: string;
  /** Routine triggers this connection offers. */
  triggers: Array<{ event: string; label: string }>;
  abilities: ReadonlyArray<string>;
  destination: "company_context" | "only_you";
  connect: { cli: string; mcp: string };
}

/** Every provider and its state in the workspace, with what it unlocks and how to connect it. */
export async function listIntegrations(client: SupabaseClient, workspaceId: string, userId: string): Promise<Integration[]> {
  const { data, error } = await client.from("connections").select("provider, status, connected_by_user_id").eq("workspace_id", workspaceId).in("provider", INTEGRATION_PROVIDERS.flatMap(connectionProviders));
  if (error) throw error;
  const rows = (data ?? []) as Array<{ provider: string; status: string; connected_by_user_id: string | null }>;
  const integrations = INTEGRATIONS.map((entry): Integration => {
    const mine = rows.filter((row) =>
      connectionProviders(entry.provider).includes(row.provider) && row.status !== "revoked" && (entry.provider !== "google" || row.connected_by_user_id === userId));
    const live = mine.filter((row) => LIVE.has(row.status));
    return {
      provider: entry.provider,
      label: entry.label,
      status: live.length ? "connected" : mine.some((row) => row.status === "pending") ? "pending" : mine.length ? "needs_reconnect" : "not_connected",
      connectedByYou: live.some((row) => row.connected_by_user_id === userId),
      ingests: entry.ingests,
      triggers: ROUTINE_TRIGGERS.filter((trigger) => trigger.provider === entry.provider).map(({ event, label }) => ({ event, label })),
      abilities: entry.abilities,
      destination: connectionDestination(entry.provider),
      connect: { cli: `draft connections connect --provider ${entry.cliName}`, mcp: `connections.connect {"provider":"${entry.provider}"}` },
    } satisfies Integration;
  });
  return [...integrations, googleDriveIntegration(rows, userId), googleCalendarIntegration(rows, userId)];
}

// Google Drive is connected through the Google sign-in, but its files go into company context, so the
// workspace counts as connected when anyone's Drive connection is live.
function googleDriveIntegration(rows: Array<{ provider: string; status: string; connected_by_user_id: string | null }>, userId: string): Integration {
  const drive = rows.filter((row) => row.provider === "google_drive" && row.status !== "revoked");
  const live = drive.filter((row) => LIVE.has(row.status));
  return {
    provider: "google_drive",
    label: "Google Drive",
    status: live.length ? "connected" : drive.length ? "needs_reconnect" : "not_connected",
    connectedByYou: live.some((row) => row.connected_by_user_id === userId),
    ingests: "Google Docs, Sheets and Slides in the synced Google Drive folders, with comments and every captured version",
    triggers: [],
    abilities: [],
    destination: "company_context",
    connect: { cli: "draft connections connect --provider google", mcp: 'connections.connect {"provider":"google"}' },
  };
}

// Google Calendar is connected through the Google sign-in. Its events stay private to the person and are never stored.
function googleCalendarIntegration(rows: Array<{ provider: string; status: string; connected_by_user_id: string | null }>, userId: string): Integration {
  const calendar = rows.filter((row) => row.provider === "google_calendar" && row.status !== "revoked" && row.connected_by_user_id === userId);
  const live = calendar.filter((row) => LIVE.has(row.status));
  return {
    provider: "google_calendar",
    label: "Google Calendar",
    status: live.length ? "connected" : calendar.length ? "needs_reconnect" : "not_connected",
    connectedByYou: live.length > 0,
    ingests: "nothing: your agent reads and changes your calendar events only when you ask",
    triggers: [],
    abilities: [],
    destination: "only_you",
    connect: { cli: "draft connections connect --provider google", mcp: 'connections.connect {"provider":"google"}' },
  };
}

// One Google sign-in connects Gmail, Google Drive and Google Calendar, so a connect link is still useful while any is missing.
async function hasEveryGoogleProduct(client: SupabaseClient, workspaceId: string, userId: string): Promise<boolean> {
  const { data, error } = await client.from("connections").select("provider, status, config_json").eq("workspace_id", workspaceId).eq("connected_by_user_id", userId).in("provider", connectionProviders("google"));
  if (error) throw error;
  const requiredScope: Record<string, string | undefined> = { google_drive: DRIVE_SCOPE, google_calendar: CALENDAR_EVENTS_SCOPE };
  const live = new Set(((data ?? []) as Array<{ provider: string; status: string; config_json?: { scopes?: string[] } }>)
    .filter((row) => {
      const scope = requiredScope[row.provider];
      return LIVE.has(row.status) && (!scope || !Array.isArray(row.config_json?.scopes) || row.config_json.scopes.includes(scope));
    })
    .map((row) => row.provider));
  return connectionProviders("google").every((provider) => live.has(provider));
}

export const hashConnectToken = (token: string) => createHash("sha256").update(token).digest("hex");

export type ConnectResult =
  | { status: "connected"; provider: IntegrationProvider; message: string }
  | { status: "pending"; provider: IntegrationProvider; message: string }
  | { status: "action_required"; action: string; provider: IntegrationProvider; url: string; expiresAt: string; message: string }
  | { status: "too_many_requests" };

/**
 * A link the person opens to connect the provider themselves. It works once, only for them, for 15 minutes,
 * and only its hash is stored. Nothing is created when the provider is already connected.
 */
export async function createConnectRequest(
  client: SupabaseClient,
  input: { workspaceId: string; userId: string; provider: IntegrationProvider; via: "mcp" | "cli" | "http" },
  deps: { now?: Date; appUrl?: string } = {},
): Promise<ConnectResult> {
  const now = deps.now ?? new Date();
  const entry = INTEGRATIONS.find((item) => item.provider === input.provider)!;
  if (input.provider === "google") {
    if (await hasEveryGoogleProduct(client, input.workspaceId, input.userId)) return { status: "connected", provider: input.provider, message: `${entry.label} is already connected. No link is needed.` };
  } else {
  const current = (await listIntegrations(client, input.workspaceId, input.userId)).find((item) => item.provider === input.provider);
  if (current?.status === "connected") return { status: "connected", provider: input.provider, message: `${entry.label} is already connected. No link is needed.` };
  if (current?.status === "pending") return { status: "pending", provider: input.provider, message: `${entry.label} is saved and waiting for its first event from the provider. No link is needed.` };
  }

  const { count, error: countError } = await client
    .from("connection_requests")
    .select("id", { count: "exact", head: true })
    .eq("requested_by_user_id", input.userId)
    .eq("status", "pending")
    .gt("expires_at", now.toISOString());
  if (countError) throw countError;
  if ((count ?? 0) >= MAX_OPEN_REQUESTS) return { status: "too_many_requests" };

  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + REQUEST_TTL_MS).toISOString();
  const { error } = await client.from("connection_requests").insert({
    workspace_id: input.workspaceId,
    requested_by_user_id: input.userId,
    provider: input.provider,
    token_hash: hashConnectToken(token),
    status: "pending",
    created_via: input.via,
    expires_at: expiresAt,
  });
  if (error) throw error;
  return {
    status: "action_required",
    action: `connect_${entry.cliName.replace("-", "_")}`,
    provider: input.provider,
    url: `${deps.appUrl ?? loadConfig().appUrl}/connect/${token}`,
    expiresAt,
    message: `Ask the person to open this link and connect ${entry.label}. Only they can use it, once, before it expires. Call connections.list to see when it is connected.`,
  };
}

export type ConnectRequestRow = { id: string; workspace_id: string; requested_by_user_id: string; provider: IntegrationProvider; status: "pending" | "completed"; expires_at: string };

/** The request behind a link, or why it can't be used. Someone else's link reads as unknown, so it reveals nothing. */
export async function findConnectRequest(client: SupabaseClient, token: string, userId: string, now: Date = new Date()): Promise<{ ok: true; request: ConnectRequestRow } | { ok: false; error: "expired_or_unknown" | "already_used" }> {
  const { data, error } = await client.from("connection_requests").select("id, workspace_id, requested_by_user_id, provider, status, expires_at").eq("token_hash", hashConnectToken(token)).maybeSingle();
  if (error) throw error;
  const request = data as ConnectRequestRow | null;
  if (!request || request.requested_by_user_id !== userId || new Date(request.expires_at) <= now) return { ok: false, error: "expired_or_unknown" };
  if (request.status === "completed") return { ok: false, error: "already_used" };
  return { ok: true, request };
}

/** Closes the request once the provider is connected. Returns false while it is not connected yet. */
export async function completeConnectRequest(client: SupabaseClient, request: ConnectRequestRow, now: Date = new Date()): Promise<boolean> {
  const current = (await listIntegrations(client, request.workspace_id, request.requested_by_user_id)).find((item) => item.provider === request.provider);
  if (current?.status !== "connected" && current?.status !== "pending") return false;
  const { error } = await client.from("connection_requests").update({ status: "completed", completed_at: now.toISOString() }).eq("id", request.id).eq("status", "pending");
  if (error) throw error;
  return true;
}
