// cloud-client.ts — CLI-scoped auth store + hosted API access
//
// Wraps draft-core/auth-state (bound to ~/.draft/personal/cli-auth.json,
// isolated from desktop's auth.json) and draft-core/device-pairing behind
// helpers the auth/context commands share. Protected commands call
// requireAccessToken() first — it never prompts, never starts pairing, and
// returns a typed failure instead.

import {
  AuthLockError,
  AuthRefreshError,
  clearCliAuthState,
  getFreshCliAccessToken,
  readCliAuthState,
  writeCliAuthState,
  type AuthState,
} from "draft-core/auth-state";
import { getCliRuntimeConfig } from "./runtime-config.ts";
import { decodeToolEnvelope } from "draft-core/tool-envelope";
import type { SourceListInput, SourceListResponse, SourceReadInput, SourceReadResponse, SourceSearchInput, SourceSearchResponse } from "draft-core/sources";
import { normalizeBackfillSummary, type HostedConnectionBackfillSummary, type HostedConnectionProvider } from "draft-core/integrations/hosted-connections";

export interface WhoamiBody {
  organization_id: string | null;
  primary_team_id: string | null;
  workspace_id: string | null;
  onboarding_completed_at: string | null;
}

export type AccessTokenResult =
  | { ok: true; token: string }
  | { ok: false; code: "not_authenticated" | "auth_busy" | "session_refresh_transient" };

/** Never prompts and never starts a pairing flow — callers surface a typed failure instead. */
export async function requireAccessToken(): Promise<AccessTokenResult> {
  const initial = readCliAuthState();
  if (!initial) return { ok: false, code: "not_authenticated" };

  const config = getCliRuntimeConfig();
  try {
    const token = await getFreshCliAccessToken({ supabaseUrl: config.supabaseUrl, publishableKey: config.supabasePublishableKey });
    return { ok: true, token };
  } catch (error) {
    if (error instanceof AuthLockError) return { ok: false, code: "auth_busy" };
    if (error instanceof AuthRefreshError) {
      if (error.kind === "terminal") {
        if (sameStoredAuthLineage(readCliAuthState(), initial)) clearCliAuthState();
        return { ok: false, code: "not_authenticated" };
      }
      return { ok: false, code: "session_refresh_transient" };
    }
    if (error instanceof Error && error.message === "not_signed_in") return { ok: false, code: "not_authenticated" };
    return { ok: false, code: "session_refresh_transient" };
  }
}

export async function fetchWhoami(token: string, signal?: AbortSignal): Promise<Response> {
  const config = getCliRuntimeConfig();
  return fetch(`${config.apiBaseUrl}/whoami`, { headers: { Authorization: `Bearer ${token}` }, signal });
}

export interface HydratedIdentity {
  organization_id: string | null;
  team_id: string | null;
  workspace_id: string | null;
  onboarding_completed_at: string | null;
}

export type WhoamiResult =
  | { ok: true; identity: HydratedIdentity }
  | { ok: false; code: "not_authenticated" | "auth_busy" | "session_refresh_transient" | "whoami_failed" };

type IdentityErrorCode = Extract<WhoamiResult, { ok: false }>["code"];
type AuthedWorkspaceResult =
  | { ok: true; token: string; workspaceId: string | null; identity: HydratedIdentity }
  | { ok: false; code: IdentityErrorCode };

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseWhoami(value: unknown): HydratedIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (
    !nullableString(body.organization_id) ||
    !nullableString(body.primary_team_id) ||
    !nullableString(body.workspace_id) ||
    !nullableString(body.onboarding_completed_at)
  ) return null;
  return {
    organization_id: body.organization_id,
    team_id: body.primary_team_id,
    workspace_id: body.workspace_id,
    onboarding_completed_at: body.onboarding_completed_at,
  };
}

function sameAuthLineage(
  current: AuthState | null,
  captured: AuthState | null,
  token: string,
): current is AuthState {
  return !!captured &&
    sameStoredAuthLineage(current, captured) &&
    captured.access_token === token &&
    current.access_token === token;
}

function sameStoredAuthLineage(
  current: AuthState | null,
  captured: AuthState | null,
): current is AuthState {
  return !!current &&
    !!captured &&
    current.access_token === captured.access_token &&
    current.refresh_token === captured.refresh_token;
}

async function resolveAuthedWorkspace(signal?: AbortSignal): Promise<AuthedWorkspaceResult> {
  const tokenResult = await requireAccessToken();
  if (!tokenResult.ok) return tokenResult;
  const captured = readCliAuthState();

  let response: Response;
  try {
    response = await fetchWhoami(tokenResult.token, signal);
  } catch {
    return { ok: false, code: "session_refresh_transient" };
  }
  if (response.status === 401 || response.status === 403) {
    if (sameAuthLineage(readCliAuthState(), captured, tokenResult.token)) clearCliAuthState();
    return { ok: false, code: "not_authenticated" };
  }
  if (!response.ok) return { ok: false, code: "whoami_failed" };

  let value: unknown;
  try {
    value = await response.json();
  } catch {
    return { ok: false, code: "whoami_failed" };
  }
  const identity = parseWhoami(value);
  if (!identity) return { ok: false, code: "whoami_failed" };

  const current = readCliAuthState();
  if (sameAuthLineage(current, captured, tokenResult.token)) {
    writeCliAuthState({
      ...current,
      organization_id: identity.organization_id,
      team_id: identity.team_id,
      workspace_id: identity.workspace_id,
      identity_resolved: true,
      onboarding_completed_at: identity.onboarding_completed_at,
    });
  }

  return { ok: true, token: tokenResult.token, workspaceId: identity.workspace_id, identity };
}

/** Always calls the hosted API live — cached identity is never authoritative on its own. */
export async function refreshIdentity(): Promise<WhoamiResult> {
  const result = await resolveAuthedWorkspace();
  return result.ok ? { ok: true, identity: result.identity } : result;
}

export interface WorkspaceDocument {
  content: string;
  sha256?: string;
}

/** One version that changed a document. */
export interface ContextDocumentChange {
  versionId: string;
  versionNumber: number;
  createdAt: string;
  creationReason: string;
  agentRunId: string | null;
  summary: string;
}

export interface WorkspaceContextSnapshot {
  versionId: string;
  versionNumber: number;
  contentHash: string;
  creationReason: string;
  createdAt: string;
  documents: Record<string, WorkspaceDocument>;
  /** Asked for with `paths` and `history`: each document's recent changes, newest first. */
  history?: Array<{ path: string; changes: ContextDocumentChange[] }>;
  /** Paths that were asked for and do not exist. */
  missing?: string[];
}

export interface WorkspaceContextFetchFilter {
  dimension?: string;
  period?: string;
  /** Exact document paths to read. */
  paths?: string[];
  /** With paths: how many recent changes to return for each. */
  history?: number;
  /** Read the context as it was at this version. */
  versionId?: string;
}

export type ContextFetchResult =
  | { ok: true; snapshot: WorkspaceContextSnapshot }
  | {
      ok: false;
      code:
        | "not_authenticated"
        | "auth_busy"
        | "session_refresh_transient"
        | "whoami_failed"
        | "no_workspace"
        | "run_credentials_incomplete"
        | "run_token_refused"
        | "context_fetch_failed"
        | "period_not_found"
        | "invalid_period"
        | "invalid_history"
        | "version_not_found";
    };

const CONTEXT_PASS_THROUGH: ReadonlyArray<string> = ["not_authenticated", "auth_busy", "session_refresh_transient", "whoami_failed", "no_workspace", "run_credentials_incomplete", "run_token_refused"];
type ContextFailureCode = Extract<ContextFetchResult, { ok: false }>["code"];

/** A sign-in or workspace failure is passed on as it is; any other failure of the call is a failed fetch. */
function contextFailure(code: FetchErrorCode): ContextFailureCode {
  return CONTEXT_PASS_THROUGH.includes(code) ? (code as ContextFailureCode) : "context_fetch_failed";
}

const EMPTY_SNAPSHOT: WorkspaceContextSnapshot = { versionId: "", versionNumber: 0, contentHash: "", creationReason: "", createdAt: "", documents: {} };

export async function fetchWorkspaceContext(
  filter?: WorkspaceContextFetchFilter,
): Promise<ContextFetchResult> {
  const call = await callToolRaw("context.read", {
    dimensions: filter?.dimension ? [filter.dimension] : undefined,
    period: filter?.period,
    paths: filter?.paths,
    history: filter?.history,
    versionId: filter?.versionId,
  });
  if (!call.ok) {
    if (call.refusal === "no_context_yet") return { ok: true, snapshot: EMPTY_SNAPSHOT };
    if (call.refusal === "period_not_found" || call.refusal === "invalid_period" || call.refusal === "invalid_history" || call.refusal === "version_not_found") return { ok: false, code: call.refusal };
    return { ok: false, code: contextFailure(call.code) };
  }

  const body = recordValue(call.output);
  if (!body || !Array.isArray(body.documents)) return { ok: false, code: "context_fetch_failed" };

  const documents: Record<string, WorkspaceDocument> = {};
  for (const entry of body.documents) {
    const doc = recordValue(entry);
    if (doc && typeof doc.path === "string" && typeof doc.content === "string") {
      documents[doc.path] = { content: doc.content, ...(typeof doc.sha256 === "string" ? { sha256: doc.sha256 } : {}) };
    }
  }
  return {
    ok: true,
    snapshot: {
      versionId: typeof body.versionId === "string" ? body.versionId : "",
      versionNumber: typeof body.versionNumber === "number" ? body.versionNumber : 0,
      contentHash: typeof body.contentHash === "string" ? body.contentHash : "",
      creationReason: typeof body.creationReason === "string" ? body.creationReason : "",
      createdAt: typeof body.createdAt === "string" ? body.createdAt : "",
      documents,
      ...(Array.isArray(body.history) ? { history: body.history.flatMap(readHistoryEntry) } : {}),
      ...(Array.isArray(body.missing) ? { missing: body.missing.filter((path): path is string => typeof path === "string") } : {}),
    },
  };
}

function readHistoryEntry(entry: unknown): Array<{ path: string; changes: ContextDocumentChange[] }> {
  const record = recordValue(entry);
  if (!record || typeof record.path !== "string" || !Array.isArray(record.changes)) return [];
  const changes = record.changes.flatMap((change): ContextDocumentChange[] => {
    const value = recordValue(change);
    if (!value || typeof value.versionId !== "string" || typeof value.versionNumber !== "number") return [];
    return [{
      versionId: value.versionId,
      versionNumber: value.versionNumber,
      createdAt: typeof value.createdAt === "string" ? value.createdAt : "",
      creationReason: typeof value.creationReason === "string" ? value.creationReason : "",
      agentRunId: typeof value.agentRunId === "string" ? value.agentRunId : null,
      summary: typeof value.summary === "string" ? value.summary : "",
    }];
  });
  return [{ path: record.path, changes }];
}

export type ContextExportFetchResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; code: Extract<ContextFetchResult, { ok: false }>["code"] | "no_context" };

export async function fetchContextExport(): Promise<ContextExportFetchResult> {
  const call = await callToolRaw("context.export", {});
  if (!call.ok) {
    if (call.refusal === "no_context_yet") return { ok: false, code: "no_context" };
    return { ok: false, code: contextFailure(call.code) };
  }
  const body = recordValue(call.output);
  if (typeof body?.url !== "string") return { ok: false, code: "context_fetch_failed" };

  // The link is the credential: it carries its own signed token, so no Authorization header goes with it.
  let response: Response;
  try {
    response = await fetch(body.url);
  } catch {
    return { ok: false, code: "session_refresh_transient" };
  }
  if (!response.ok) return { ok: false, code: "context_fetch_failed" };
  return { ok: true, bytes: new Uint8Array(await response.arrayBuffer()) };
}

export interface SessionListItem {
  id: string;
  provider: string;
  verified: boolean;
  display: string | null;
  project: string | null;
  cwd: string | null;
  started_at: string;
  ended_at: string | null;
  status: string;
  summary_status: string;
  has_summary: boolean;
}

export type FetchResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: FetchErrorCode };

export type FetchErrorCode =
  | "not_authenticated"
  | "run_credentials_incomplete"
  | "run_token_refused"
  | "auth_busy"
  | "session_refresh_transient"
  | "whoami_failed"
  | "no_workspace"
  | "request_failed"
  | "malformed_response"
  | "aborted"
  | "not_supported"
  | "not_found"
  | "linear_webhook_create_failed"
  | "slack_channel_list_failed"
  | "slack_channel_join_failed"
  | "slack_channel_leave_failed"
  | "github_installation_conflict"
  | "drive_not_connected"
  | "google_reconnect_required"
  | "drive_folder_already_synced"
  | "drive_not_a_folder"
  | "drive_folder_forbidden"
  | "not_folder_owner"
  | "google_already_connected"
  | "google_oauth_not_configured"
  | "connection_update_conflict"
  | "skill_not_found"
  | "duplicate_name"
  | "invalid_name"
  | "missing_required_fields"
  | "missing_content"
  | "malformed_frontmatter";

async function authedFetch(path: string, init?: RequestInit): Promise<{ ok: true; token: string; workspaceId: string; response: Response } | { ok: false; code: FetchErrorCode }> {
  const resolved = await resolveAuthedWorkspace();
  if (!resolved.ok) return resolved;
  if (!resolved.workspaceId) return { ok: false, code: "no_workspace" };

  const config = getCliRuntimeConfig();
  let response: Response;
  try {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${resolved.token}`);
    response = await fetch(`${config.apiBaseUrl}/workspaces/${encodeURIComponent(resolved.workspaceId)}${path}`, {
      ...init,
      headers,
    });
  } catch {
    if (init?.signal?.aborted) return { ok: false, code: "aborted" };
    return { ok: false, code: "session_refresh_transient" };
  }
  return { ok: true, token: resolved.token, workspaceId: resolved.workspaceId, response };
}

export type BackendProvider = Exclude<HostedConnectionProvider, "claude-code" | "google"> | "claude_code" | "gmail" | "google_drive" | "google_calendar";
export type BackendConnectionProvider = BackendProvider | "claude_session";
export type BackendConnectionStatus = "pending" | "active" | "degraded" | "error" | "revoked" | "expired";

export interface HostedConnectionTransport {
  provider: BackendConnectionProvider;
  status: BackendConnectionStatus | null;
  display_name: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
  channel_ids?: string[];
  backfill?: HostedConnectionBackfillSummary;
}

export type HostedConnectBody =
  | { provider: "claude_session" }
  | { provider: "fireflies"; api_token: string }
  | { provider: "linear"; api_token: string }
  | { provider: "granola"; api_token: string; account_kind: "personal" | "workspace" }
  | { provider: "slack"; bot_token: string; app_token: string; channel_ids: string[] }
  | { provider: "claude_code"; token: string };

export type ConnectIntegrationResult =
  | { ok: true }
  | { ok: true; cleanup_pending: true }
  | { ok: true; webhookUrl: string; webhookSecret: string };

export interface GithubInstallSession {
  code: string;
  installUrl: string;
  originWorkspaceId: string;
}

export type GithubInstallPollAdapterErrorCode =
  | IdentityErrorCode
  | "no_workspace"
  | "workspace_changed"
  | "poll_failed";

export interface GithubInstallPollAdapter {
  fetch: typeof fetch;
  failureCode(): GithubInstallPollAdapterErrorCode | undefined;
}

export interface HostedSlackChannel {
  id: string;
  name: string;
  memberCount: number;
  isMember: boolean;
}

export interface SlackMembershipFailure {
  channel_id: string;
  operation: "join" | "leave";
  code: "slack_channel_join_failed" | "slack_channel_leave_failed";
}

export interface SlackMembershipReconcileResult {
  ok: boolean;
  channel_ids: string[];
  joined: string[];
  left: string[];
  failed: SlackMembershipFailure[];
}

const SAFE_BACKEND_ERROR_CODES = new Set<FetchErrorCode>([
  "not_supported",
  "not_found",
  "linear_webhook_create_failed",
  "slack_channel_list_failed",
  "slack_channel_join_failed",
  "slack_channel_leave_failed",
  "github_installation_conflict",
  "drive_not_connected",
  "google_reconnect_required",
  "drive_folder_already_synced",
  "drive_not_a_folder",
  "drive_folder_forbidden",
  "not_folder_owner",
  "google_already_connected",
  "google_oauth_not_configured",
  "connection_update_conflict",
  "skill_not_found",
  "duplicate_name",
  "invalid_name",
  "missing_required_fields",
  "missing_content",
  "malformed_frontmatter",
]);
const BACKEND_PROVIDERS = new Set<BackendConnectionProvider>([
  "github",
  "slack",
  "linear",
  "fireflies",
  "granola",
  "claude_code",
  "claude_session",
  "gmail",
  "google_drive",
  "google_calendar",
]);
const BACKEND_CONNECTION_STATUSES = new Set<BackendConnectionStatus>([
  "pending",
  "active",
  "degraded",
  "error",
  "revoked",
  "expired",
]);

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringArrayValue(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? [...value]
    : null;
}

function safeBackendError(value: unknown): FetchErrorCode | null {
  const body = recordValue(value);
  return typeof body?.error === "string" && SAFE_BACKEND_ERROR_CODES.has(body.error as FetchErrorCode)
    ? body.error as FetchErrorCode
    : null;
}

async function requestValue<T>(
  path: string,
  init: RequestInit | undefined,
  decode: (value: unknown) => T | null,
): Promise<FetchResult<T>> {
  const result = await authedFetch(path, init);
  if (!result.ok) return result;

  let value: unknown;
  try {
    value = await result.response.json();
  } catch {
    return { ok: false, code: result.response.ok ? "malformed_response" : "request_failed" };
  }
  if (!result.response.ok) {
    return { ok: false, code: safeBackendError(value) ?? "request_failed" };
  }
  const decoded = decode(value);
  return decoded === null
    ? { ok: false, code: "malformed_response" }
    : { ok: true, value: decoded };
}

/** `refusal` is the code of the tool's own "no", when that is why the call failed. */
export type ToolCallResult =
  | { ok: true; output: unknown }
  // `message` is the tool's own words for why not, when it gave some. `toolStatus` says which kind of "no" it was.
  | { ok: false; code: FetchErrorCode; refusal?: string; message?: string; toolStatus?: "refused" | "denied" | "invalid" | "error" | "malformed" };

type RunCredentialsRead =
  | { kind: "none" }
  | { kind: "run"; runId: string; token: string }
  | { kind: "incomplete"; missing: "DRAFT_RUN_ID" | "DRAFT_RUN_TOKEN" };

/** An agent run is given both variables when Draft starts it. Having only one is a setup mistake, not a sign-in. */
function readRunCredentials(env: NodeJS.ProcessEnv = process.env): RunCredentialsRead {
  const runId = env.DRAFT_RUN_ID?.trim();
  const token = env.DRAFT_RUN_TOKEN?.trim();
  if (runId && token) return { kind: "run", runId, token };
  if (runId) return { kind: "incomplete", missing: "DRAFT_RUN_TOKEN" };
  if (token) return { kind: "incomplete", missing: "DRAFT_RUN_ID" };
  return { kind: "none" };
}

const RUN_MODE_MESSAGES: Partial<Record<FetchErrorCode, string>> = {
  run_credentials_incomplete: "DRAFT_RUN_ID and DRAFT_RUN_TOKEN must both be set to act as an agent run. Set both, or unset both to use your own sign-in.",
  run_token_refused: "The run token was refused. The run may have finished.",
};

/** The words for a failure that only happens when acting as a run, or null for any other code. */
export function runModeErrorMessage(code: string): string | null {
  return RUN_MODE_MESSAGES[code as FetchErrorCode] ?? null;
}

type ToolTransport =
  | { ok: true; response: Response; asRun: boolean }
  | { ok: false; code: FetchErrorCode; message?: string };

/** Sends a tool call as the run when run credentials are set, and as the signed-in person otherwise. */
async function sendToolCall(name: string, body: string): Promise<ToolTransport> {
  const credentials = readRunCredentials();
  if (credentials.kind === "incomplete") {
    return { ok: false, code: "run_credentials_incomplete", message: `${credentials.missing} is not set. ${RUN_MODE_MESSAGES.run_credentials_incomplete}` };
  }
  if (credentials.kind === "none") {
    const result = await authedFetch(`/tools/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return result.ok ? { ok: true, response: result.response, asRun: false } : result;
  }
  try {
    const response = await fetch(`${getCliRuntimeConfig().apiBaseUrl}/runs/${encodeURIComponent(credentials.runId)}/tools/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${credentials.token}` },
      body,
    });
    return { ok: true, response, asRun: true };
  } catch {
    return { ok: false, code: "session_refresh_transient" };
  }
}

/** Calls one of Draft's tools as the agent run when run credentials are set, else as the signed-in person. The answer is the tool's output, or why the call did not work. */
async function callToolRaw(name: string, input: unknown): Promise<ToolCallResult> {
  const result = await sendToolCall(name, JSON.stringify(input ?? {}));
  if (!result.ok) return result;
  if (result.asRun && result.response.status === 401) return { ok: false, code: "run_token_refused", message: RUN_MODE_MESSAGES.run_token_refused };

  let value: unknown;
  try {
    value = await result.response.json();
  } catch {
    return { ok: false, code: result.response.ok ? "malformed_response" : "request_failed" };
  }
  if (!result.response.ok) {
    // An invalid or denied call is answered as a tool envelope that says why. Keep that message.
    const outcome = decodeToolEnvelope(value);
    if (!outcome.ok && outcome.status !== "malformed" && typeof recordValue(value)?.status === "string") {
      return { ok: false, code: "request_failed", refusal: outcome.code, message: outcome.message, toolStatus: outcome.status };
    }
    return { ok: false, code: safeBackendError(value) ?? "request_failed" };
  }

  const outcome = decodeToolEnvelope(value);
  if (outcome.ok) return { ok: true, output: outcome.output };
  if (outcome.status !== "refused") return { ok: false, code: "request_failed", message: outcome.message, toolStatus: outcome.status };
  return { ok: false, code: safeBackendError({ error: outcome.code }) ?? "request_failed", refusal: outcome.code, message: outcome.message, toolStatus: "refused" };
}

/** Calls any Draft tool as the signed-in person and keeps the tool's own answer, for commands that show it. */
export const callPersonTool = (name: string, input: unknown): Promise<ToolCallResult> => callToolRaw(name, input);

async function callTool<T>(name: string, input: unknown, decode: (output: unknown) => T | null): Promise<FetchResult<T>> {
  const call = await callToolRaw(name, input);
  if (!call.ok) return { ok: false, code: call.code };
  const decoded = decode(call.output);
  return decoded === null ? { ok: false, code: "malformed_response" } : { ok: true, value: decoded };
}

function decodeConnection(value: unknown): HostedConnectionTransport | null {
  const row = recordValue(value);
  if (
    !row ||
    typeof row.provider !== "string" ||
    !BACKEND_PROVIDERS.has(row.provider as BackendConnectionProvider) ||
    !(row.status === null || (
      typeof row.status === "string" &&
      BACKEND_CONNECTION_STATUSES.has(row.status as BackendConnectionStatus)
    )) ||
    !nullableString(row.display_name) ||
    !nullableString(row.last_success_at) ||
    !nullableString(row.last_error_at)
  ) return null;

  const connection: HostedConnectionTransport = {
    provider: row.provider as BackendConnectionProvider,
    status: row.status as BackendConnectionStatus | null,
    display_name: row.display_name,
    last_success_at: row.last_success_at,
    last_error_at: row.last_error_at,
  };
  if (connection.provider === "slack") {
    const channelIds = stringArrayValue(row.channel_ids);
    if (!channelIds) return null;
    connection.channel_ids = channelIds;

    const backfill = normalizeBackfillSummary(row.backfill);
    if (backfill) connection.backfill = backfill;
  }
  return connection;
}

function decodeOk(value: unknown): { ok: true } | null {
  const body = recordValue(value);
  return body?.ok === true ? { ok: true } : null;
}

function connectRequestBody(body: HostedConnectBody): HostedConnectBody {
  switch (body.provider) {
    case "claude_session":
      return { provider: "claude_session" };
    case "fireflies":
    case "linear":
      return { provider: body.provider, api_token: body.api_token };
    case "granola":
      return { provider: "granola", api_token: body.api_token, account_kind: body.account_kind };
    case "slack":
      return {
        provider: "slack",
        bot_token: body.bot_token,
        app_token: body.app_token,
        channel_ids: [...body.channel_ids],
      };
    case "claude_code":
      return { provider: "claude_code", token: body.token };
  }
}

export function listConnections(): Promise<FetchResult<{ connections: HostedConnectionTransport[] }>> {
  return requestValue("/connections", undefined, (value) => {
    const body = recordValue(value);
    if (!body || !Array.isArray(body.connections)) return null;
    const connections: HostedConnectionTransport[] = [];
    for (const raw of body.connections) {
      const row = recordValue(raw);
      if (!row || typeof row.provider !== "string") return null;
      if (!BACKEND_PROVIDERS.has(row.provider as BackendConnectionProvider)) continue;
      const connection = decodeConnection(raw);
      if (!connection) return null;
      connections.push(connection);
    }
    return { connections };
  });
}

export function connectIntegration(body: HostedConnectBody): Promise<FetchResult<ConnectIntegrationResult>> {
  return requestValue("/connections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(connectRequestBody(body)),
  }, (value) => {
    const response = recordValue(value);
    if (response?.ok !== true) return null;
    if (body.provider === "fireflies") {
      return typeof response.webhookUrl === "string" && response.webhookUrl.length > 0 &&
        typeof response.webhookSecret === "string" && response.webhookSecret.length > 0
        ? { ok: true, webhookUrl: response.webhookUrl, webhookSecret: response.webhookSecret }
        : null;
    }
    if (body.provider === "linear") {
      if (response.cleanup_pending === undefined) return { ok: true };
      return response.cleanup_pending === true ? { ok: true, cleanup_pending: true } : null;
    }
    return { ok: true };
  });
}

export async function createGithubInstallSession(signal?: AbortSignal): Promise<FetchResult<GithubInstallSession>> {
  const result = await authedFetch("/github/install-sessions", { method: "POST", signal });
  if (!result.ok) return result;
  let value: unknown;
  try {
    value = await result.response.json();
  } catch {
    return { ok: false, code: result.response.ok ? "malformed_response" : "request_failed" };
  }
  if (!result.response.ok) {
    return { ok: false, code: safeBackendError(value) ?? "request_failed" };
  }
  const body = recordValue(value);
  if (!body || typeof body.code !== "string" || body.code.length === 0 || typeof body.installUrl !== "string") {
    return { ok: false, code: "malformed_response" };
  }
  try {
    const url = new URL(body.installUrl);
    if (url.protocol !== "https:" || url.hostname !== "github.com") {
      return { ok: false, code: "malformed_response" };
    }
  } catch {
    return { ok: false, code: "malformed_response" };
  }
  return {
    ok: true,
    value: {
      code: body.code,
      installUrl: body.installUrl,
      originWorkspaceId: result.workspaceId,
    },
  };
}

export function createGithubInstallPollAdapter(originWorkspaceId: string, code: string): GithubInstallPollAdapter {
  let failure: GithubInstallPollAdapterErrorCode | undefined;
  return {
    failureCode: () => failure,
    fetch: (async (_input, init) => {
      failure = undefined;
      const resolved = await resolveAuthedWorkspace(init?.signal ?? undefined);
      if (!resolved.ok) {
        if (init?.signal?.aborted) throw new Error("github_poll_aborted");
        failure = resolved.code;
        throw new Error("github_poll_identity_failed");
      }
      if (!resolved.workspaceId) {
        failure = "no_workspace";
        throw new Error("github_poll_identity_failed");
      }
      if (resolved.workspaceId !== originWorkspaceId) {
        failure = "workspace_changed";
        throw new Error("github_poll_workspace_changed");
      }
      const config = getCliRuntimeConfig();
      try {
        return await fetch(
          `${config.apiBaseUrl}/workspaces/${encodeURIComponent(originWorkspaceId)}/github/install-sessions/${encodeURIComponent(code)}`,
          {
            signal: init?.signal,
            headers: { Authorization: `Bearer ${resolved.token}` },
          },
        );
      } catch (error) {
        if (init?.signal?.aborted) throw error;
        failure = "poll_failed";
        throw new Error("github_poll_request_failed");
      }
    }) as typeof fetch,
  };
}

export interface GoogleConnectSession {
  code: string;
  authUrl: string;
}

export type GoogleConnectPoll = { status: "pending" | "connected" } | { status: "error"; errorCode: string | null };

export async function createGoogleConnectSession(signal?: AbortSignal): Promise<FetchResult<GoogleConnectSession>> {
  return requestValue("/google/connect-sessions", { method: "POST", signal }, (value) => {
    const body = recordValue(value);
    if (!body || typeof body.code !== "string" || body.code.length === 0 || typeof body.authUrl !== "string") return null;
    try {
      const url = new URL(body.authUrl);
      if (url.protocol !== "https:" || url.hostname !== "accounts.google.com") return null;
    } catch {
      return null;
    }
    return { code: body.code, authUrl: body.authUrl };
  });
}

export function pollGoogleConnectSession(code: string, signal?: AbortSignal): Promise<FetchResult<GoogleConnectPoll>> {
  return requestValue(`/google/connect-sessions/${encodeURIComponent(code)}`, { signal }, (value) => {
    const body = recordValue(value);
    if (body?.status === "pending" || body?.status === "connected") return { status: body.status };
    if (body?.status === "error") return { status: "error", errorCode: typeof body.errorCode === "string" ? body.errorCode : null };
    return null;
  });
}

export interface MintSessionIngestTokenInput {
  label: string | null;
  projectKey: string;
  allowedProviders: string[];
}

export async function mintSessionIngestToken(
  input: MintSessionIngestTokenInput,
): Promise<FetchResult<{ id: string; token: string; workspaceId: string; sessionProjectId: string; credentialScope: string }>> {
  const result = await authedFetch("/sessions/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label: input.label, projectKey: input.projectKey, allowedProviders: input.allowedProviders }),
  });
  if (!result.ok) return result;
  if (!result.response.ok) return { ok: false, code: "request_failed" };
  const body = await result.response.json() as { id: string; token: string; sessionProjectId: string; credentialScope: string };
  return {
    ok: true,
    value: {
      id: body.id,
      token: body.token,
      workspaceId: result.workspaceId,
      sessionProjectId: body.sessionProjectId,
      credentialScope: body.credentialScope,
    },
  };
}

export async function adminRevokeSessionIngestToken(credentialId: string): Promise<FetchResult<{ ok: true }>> {
  return requestValue(`/sessions/tokens/${encodeURIComponent(credentialId)}`, { method: "DELETE" }, decodeOk);
}

export type IngestTokenActionResult =
  | { ok: true; value: { id: string; token: string } }
  | { ok: false; code: "invalid_ingest_token" | "request_failed" | "session_refresh_transient" };

// Credential-gated, not Draft user auth — presents the ingest token itself
// as bearer auth, the same path /sessions/ingest uses. Deliberately does
// NOT go through authedFetch/resolveAuthedWorkspace.
export async function rotateSessionIngestToken(currentToken: string): Promise<IngestTokenActionResult> {
  const config = getCliRuntimeConfig();
  let response: Response;
  try {
    response = await fetch(`${config.apiBaseUrl}/sessions/tokens/rotate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${currentToken}` },
    });
  } catch {
    return { ok: false, code: "session_refresh_transient" };
  }
  if (response.status === 401) return { ok: false, code: "invalid_ingest_token" };
  if (!response.ok) return { ok: false, code: "request_failed" };
  const body = await response.json() as { id: string; token: string };
  return { ok: true, value: { id: body.id, token: body.token } };
}

export async function revokeSessionIngestTokenWithGrace(currentToken: string): Promise<FetchResult<{ ok: true }>> {
  const config = getCliRuntimeConfig();
  let response: Response;
  try {
    response = await fetch(`${config.apiBaseUrl}/sessions/tokens/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${currentToken}` },
    });
  } catch {
    return { ok: false, code: "session_refresh_transient" };
  }
  if (response.status === 401) return { ok: false, code: "request_failed" };
  if (!response.ok) return { ok: false, code: "request_failed" };
  return { ok: true, value: { ok: true } };
}

export interface ListSessionsFilters {
  provider?: string;
  user?: string;
  since?: string;
}

export async function fetchSessions(filters: ListSessionsFilters = {}): Promise<FetchResult<SessionListItem[]>> {
  const query = new URLSearchParams();
  if (filters.provider) query.set("provider", filters.provider);
  if (filters.user) query.set("user", filters.user);
  if (filters.since) query.set("since", filters.since);
  const qs = query.toString();

  const result = await authedFetch(`/sessions${qs ? `?${qs}` : ""}`);
  if (!result.ok) return result;
  if (!result.response.ok) return { ok: false, code: "request_failed" };
  const body = await result.response.json() as { sessions: SessionListItem[] };
  return { ok: true, value: body.sessions };
}

export interface RoutineRun {
  id: string;
  status: "running" | "completed" | "failed" | "skipped";
  startedBy: { type: "schedule" } | { type: "manual" } | { type: "event"; event: string };
  startedAt: string;
  endedAt: string | null;
  result: string | null;
  skipReason?: string | null;
}

/** The agent part of a routine. Built-in routines have no agent. */
/** One step of a routine, as the routine lists it. */
export interface RoutineStepInfo {
  key: string;
  prompt: string;
  model: string | null;
  fanOut: { over: string; filter?: string };
  inputsFrom?: string[];
}

export interface RoutineAgent {
  prompt: string;
  harness: string;
  model: string | null;
  steps?: RoutineStepInfo[];
  events?: string[];
  onSchedule?: false;
  canNotify?: boolean;
  postChannels?: "joined" | string[];
  github?: { repos: string[]; access: "read" | "write" };
  createdByName: string | null;
  missingConnections: string[];
  lastRun: RoutineRun | null;
}

export interface RoutineSummary {
  id: string;
  taskType: string;
  title: string;
  enabled: boolean;
  scheduleDescription: string;
  preset: string;
  time: string | null;
  weekday: string | null;
  timezone: string;
  cron: string | null;
  nextRunAt: string | null;
  kind: "once" | "recurring" | "event";
  runAt: string | null;
  firedAt: string | null;
  madeByAgent: boolean;
  createdVia: string;
  createdByRunId: string | null;
  createdBySessionId: string | null;
  visibility: "shared" | "private";
  canEdit: boolean;
  updatedByName: string | null;
  builtIn?: Pick<RoutineAgent, "prompt" | "harness" | "model"> & { reasoningEffort?: string };
  agent: RoutineAgent | null;
}

export type SessionReadResult =
  | { kind: "summary"; summary: string | null; occurred_at?: string }
  | { kind: "transcript"; messages: { seq: number; role: string; content: string; created_at: string }[]; windows?: { start_seq: number; end_seq: number }[]; truncated_bytes?: number };

export interface ReadTranscriptOptions {
  grep?: string;
  context?: number;
  maxBytes?: number;
}

export async function fetchSessionRead(sessionId: string, mode: "summary" | "transcript", options: ReadTranscriptOptions = {}): Promise<FetchResult<SessionReadResult>> {
  const query = new URLSearchParams();
  query.set(mode, "");
  if (mode === "transcript") {
    if (options.grep) query.set("grep", options.grep);
    if (options.context) query.set("context", String(options.context));
    if (options.maxBytes) query.set("maxBytes", String(options.maxBytes));
  }
  const result = await authedFetch(`/sessions/${encodeURIComponent(sessionId)}?${query.toString()}`);
  if (!result.ok) return result;
  if (result.response.status === 404) return { ok: false, code: "request_failed" };
  if (!result.response.ok) return { ok: false, code: "request_failed" };
  const body = await result.response.json() as {
    messages: { seq: number; role: string; content: string; created_at: string }[];
    windows?: { start_seq: number; end_seq: number }[];
    truncated_bytes?: number;
    summary: string | null;
    occurred_at?: string;
  };
  return mode === "transcript"
    ? { ok: true, value: { kind: "transcript", messages: body.messages, windows: body.windows, truncated_bytes: body.truncated_bytes } }
    : { ok: true, value: { kind: "summary", summary: body.summary, occurred_at: body.occurred_at } };
}

export interface SessionSearchItem {
  session_id: string;
  agent_session_id: string | null;
  provider: string | null;
  verified: boolean;
  display: string | null;
  occurred_at: string;
  snippet: string;
}

export interface SearchSessionsFilters {
  q: string;
  provider?: string;
  user?: string;
  since?: string;
}

export async function fetchSessionsSearch(filters: SearchSessionsFilters): Promise<FetchResult<SessionSearchItem[]>> {
  const query = new URLSearchParams();
  query.set("q", filters.q);
  if (filters.provider) query.set("provider", filters.provider);
  if (filters.user) query.set("user", filters.user);
  if (filters.since) query.set("since", filters.since);

  const result = await authedFetch(`/sessions/search?${query.toString()}`);
  if (!result.ok) return result;
  if (!result.response.ok) return { ok: false, code: "request_failed" };
  const body = await result.response.json() as { sessions: SessionSearchItem[] };
  return { ok: true, value: body.sessions };
}

export function fetchSourcesSearch(input: SourceSearchInput): Promise<FetchResult<SourceSearchResponse>> {
  return callTool("sources.search", input, (value) => {
    const body = recordValue(value);
    return body && Array.isArray(body.results) && typeof body.consistency === "string"
      ? body as unknown as SourceSearchResponse
      : null;
  });
}

export function fetchSourcesList(input: SourceListInput): Promise<FetchResult<SourceListResponse>> {
  return callTool("sources.list", input, (value) => {
    const body = recordValue(value);
    return body && Array.isArray(body.sources) && (body.next_cursor === null || typeof body.next_cursor === "string")
      ? body as unknown as SourceListResponse
      : null;
  });
}

export interface AppSessionSummary {
  id: string;
  harness: string;
  model: string | null;
  title: string | null;
  status: string;
  started_at: string;
  ended_at: string | null;
  last_event_at: string | null;
  folder_name: string | null;
  mine: boolean;
  /** What the status means to a person. An older backend does not send it. */
  condition?: { key: string; label: string };
}

export interface AppSessionEventsPage {
  session: Record<string, unknown>;
  events: Array<{ seq: number; kind: string; payload: unknown; created_at: string }>;
  next_after_seq: number | null;
}

export function fetchAppSessions(input: { provider?: string; since?: string; until?: string; limit?: number; cursor?: string }): Promise<FetchResult<{ sessions: AppSessionSummary[]; next_cursor: string | null }>> {
  return callTool("sessions.list", input, (value) => {
    const body = recordValue(value);
    return body && Array.isArray(body.sessions) && (body.next_cursor === null || typeof body.next_cursor === "string")
      ? body as unknown as { sessions: AppSessionSummary[]; next_cursor: string | null }
      : null;
  });
}

export function fetchAppSession(sessionId: string, afterSeq?: number, limit?: number): Promise<FetchResult<AppSessionEventsPage>> {
  return callTool("sessions.read", { session_id: sessionId, after_seq: afterSeq, limit }, (value) => {
    const body = recordValue(value);
    return body && recordValue(body.session) && Array.isArray(body.events) &&
      (body.next_after_seq === null || typeof body.next_after_seq === "number")
      ? body as unknown as AppSessionEventsPage
      : null;
  });
}

export function fetchSourceRead(input: SourceReadInput): Promise<FetchResult<SourceReadResponse>> {
  return callTool("sources.read", {
    source_item_id: input.source_item_id,
    representation: input.representation,
    max_bytes: input.max_bytes,
    cursor: input.cursor,
  }, (value) => {
    const body = recordValue(value);
    return body && typeof body.content === "string" && typeof body.representation === "string"
      ? body as unknown as SourceReadResponse
      : null;
  });
}

const DIMENSION_INDEX_PATTERN = /^([^/]+)\/index\.md$/;

export function discoverDimensions(documents: Record<string, WorkspaceDocument>): { name: string; path: string }[] {
  const found: { name: string; path: string }[] = [];
  for (const path of Object.keys(documents)) {
    const match = DIMENSION_INDEX_PATTERN.exec(path);
    if (match) found.push({ name: match[1], path });
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

export interface SkillSummary {
  name: string;
  description: string;
}

export interface SkillDetail {
  name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, unknown> | null;
  allowedTools: string | null;
  content: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
}

export interface AddOrUpdateSkillBody {
  name?: string;
  description?: string;
  content: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
  allowed_tools?: string;
}

function decodeSkillSummary(value: unknown): SkillSummary | null {
  const row = recordValue(value);
  if (!row || typeof row.name !== "string" || typeof row.description !== "string") return null;
  return { name: row.name, description: row.description };
}

function decodeSkillDetail(value: unknown): SkillDetail | null {
  const row = recordValue(value);
  if (
    !row ||
    typeof row.name !== "string" ||
    typeof row.description !== "string" ||
    typeof row.content !== "string" ||
    typeof row.createdBy !== "string" ||
    typeof row.createdAt !== "string" ||
    typeof row.updatedAt !== "string" ||
    !nullableString(row.license) ||
    !nullableString(row.compatibility) ||
    !nullableString(row.allowedTools) ||
    !nullableString(row.updatedBy)
  ) return null;
  const metadata = row.metadata === null || row.metadata === undefined
    ? null
    : recordValue(row.metadata);
  if (row.metadata !== null && row.metadata !== undefined && metadata === null) return null;
  return {
    name: row.name,
    description: row.description,
    license: row.license,
    compatibility: row.compatibility,
    metadata,
    allowedTools: row.allowedTools,
    content: row.content,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  };
}

export function listSkills(): Promise<FetchResult<{ skills: SkillSummary[] }>> {
  return callTool("skills.list", {}, (value) => {
    const body = recordValue(value);
    if (!body || !Array.isArray(body.skills)) return null;
    const skills: SkillSummary[] = [];
    for (const raw of body.skills) {
      const skill = decodeSkillSummary(raw);
      if (!skill) return null;
      skills.push(skill);
    }
    return { skills };
  });
}

export function readSkill(name: string): Promise<FetchResult<SkillDetail>> {
  return callTool("skills.read", { name }, decodeSkillDetail);
}

export function addSkill(body: AddOrUpdateSkillBody): Promise<FetchResult<SkillDetail>> {
  return callTool("skills.add", body, decodeSkillDetail);
}

export function updateSkill(name: string, body: AddOrUpdateSkillBody): Promise<FetchResult<SkillDetail>> {
  return callTool("skills.update", { ...body, name }, decodeSkillDetail);
}

export function removeSkill(name: string): Promise<FetchResult<{ ok: true }>> {
  return callTool("skills.delete", { name }, decodeOk);
}
