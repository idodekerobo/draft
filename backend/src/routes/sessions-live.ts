import { trace } from "draft-core/latency-trace";
import { validateSessionMessage } from "draft-core/live-sessions";
import { createSessionAndQueueFirstMessage, startFingerprint, isStartId } from "../metaharness/sessions/cloud/session-start";
import { CODEX_ROLLOUT_OBJECT, CODEX_ROLLOUT_META_OBJECT, RAW_BUCKET, RAW_SESSION_FILE } from "../metaharness/sessions/raw";
import { claudeLoginFailed, reportCloudSessionLoginFailure } from "../metaharness/sessions/cloud/login-failure";
import { canReadParent } from "../metaharness/sessions/access";
import { peerLabel } from "../metaharness/sessions/team";
import { notifyWatches } from "../metaharness/sessions/production";
import { withHostAuth } from "../auth/with-host-auth";
import { withAuth } from "../auth/withAuth";
import { serviceClient } from "../db/client";
import { recordError } from "../errors/record-error";
import { productionStartDeps } from "../metaharness/sessions/cloud/deps";
import { parseCloudStart } from "../metaharness/sessions/cloud/parse-start";
import { cloudCredentialSupported } from "../metaharness/sessions/cloud/harness-credentials";
import { beginCloudSession } from "../metaharness/sessions/cloud/start";
import { sleepCloudSession } from "../metaharness/sessions/cloud/sleep";
import { discardSnapshot, snapshotKeyOf, storageSnapshotStore } from "../metaharness/sessions/cloud/snapshot-seed";
import { wakeCloudSession } from "../metaharness/sessions/cloud/wake";
import { resumableSessionIds } from "../metaharness/sessions/cloud/resume";
import { reviveAndWake } from "./sessions-live-resume";
import { checkpointCloudLogin, renewCloudLease } from "../metaharness/sessions/cloud/harness-credentials";
import { LOGIN_LEASE_HEADER } from "draft-core/host/login-lease";
import { CLAUDE_LAUNCH_ONLY_MODES, DEFAULT_HARNESS_ID, HARNESSES, adapterSupportsTarget, getAdapter, harnessModeValues, interactiveAdapterFor, isEffortFor, isHarnessId, isKnownModel } from "draft-core/harnesses";
import { EVENTS_PAGE_SIZE, splitAuthor, stripAttachedLines } from "draft-core/live-sessions";
import { loadTurnAttachments } from "../metaharness/sessions/features/attachments/load";
import { ACTIVE_AGENT_RUN_STATUSES } from "draft-core/run-spec";
import { isIncomingLine, type IncomingLine } from "draft-core/harnesses/claude/live-lines";
import { eventsForAdapter } from "../ingestion/harness-lines";
import { latestNativeTitle } from "draft-core/harnesses/claude/native-title";
import type { SessionEventRow, SessionRow } from "../types/tables";
import { loadDisplayNames } from "./session-display-names";
import { failQueuedInputs, loadViewerInputs, matchConsumedInputs } from "./sessions-live-inputs";
import { SESSION_COLUMNS, authorize, authorizeHostMember, authorizeHostSession, authorizeOwned, errorResponse, denyForeignHome, hostIdFor, knownDbError, loadOwnedSession, optionalString, readBody } from "./sessions-live-shared";

type WorkspaceRequest = Bun.BunRequest<"/workspaces/:id/live-sessions">;
type SessionRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId">;
type EventsRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/events">;
type LinesRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/lines">;
type HeartbeatRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/heartbeat">;
type EndRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/end">;
type DeleteRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId">;
type SeenRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/seen">;
type PinRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/pin">;
type ReopenRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/reopen">;
type ResumeCloudRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/resume">;
type RawRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/raw">;
type RawDownloadRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/raw/download">;
type RawCompleteRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/raw/complete">;
type HostSleepRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/host/sleep">;

const MAX_LINES_PER_POST = 2000;
const MAX_EVENTS_PAGE = 1000;
const LIST_LIMIT = 50;
const TITLE_MAX_CHARS = 120;
const RAW_FILE = /^(root|subagents\/agent-[A-Za-z0-9_-]+)\.jsonl$|^codex-rollout\.jsonl$|^codex-rollout-meta\.json$/;

/** Postgres text and jsonb reject NUL, so one binary tool output would fail the whole batch on every retry. */
function stripNul<T>(value: T): T {
  if (typeof value === "string") return (value.includes("\u0000") ? value.replaceAll("\u0000", "") : value) as T;
  if (Array.isArray(value)) return value.map(stripNul) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, stripNul(entry)])) as T;
  }
  return value;
}

/** The sessions with their owners' names, and the caller's own name, from one lookup. */
async function withOwnerNames(workspaceId: string, sessions: SessionRow[], callerId: string) {
  const names = await loadDisplayNames(serviceClient, [...new Set([callerId, ...sessions.map((s) => s.owner_user_id)])], []);
  if (!names.ok) return errorResponse(names.code, 500, names.detail, workspaceId);
  let resumable: Set<string>;
  try {
    resumable = await resumableSessionIds(serviceClient, workspaceId, sessions, callerId);
  } catch (error) {
    return errorResponse("sessions_lookup_failed", 500, error, workspaceId);
  }
  return {
    sessions: sessions.map((s) => ({ ...s, owner_name: names.users.get(s.owner_user_id) ?? null, mine: s.owner_user_id === callerId, can_resume: resumable.has(s.id) })),
    viewer: { id: callerId, name: names.users.get(callerId) ?? "A teammate" },
  };
}

type ViewerState = { seen_through_seq: number | null; pinned_at: string | null };

async function loadViewerState(userId: string, sessionIds: string[]): Promise<Map<string, ViewerState> | Error> {
  if (sessionIds.length === 0) return new Map();
  const { data, error } = await serviceClient.from("session_viewer_state").select("session_id, seen_through_seq, pinned_at")
    .eq("user_id", userId).in("session_id", sessionIds);
  if (error) return new Error(error.message);
  return new Map((data ?? []).map((r: { session_id: string; seen_through_seq: number | null; pinned_at: string | null }) =>
    [r.session_id, { seen_through_seq: r.seen_through_seq === null ? null : Number(r.seen_through_seq), pinned_at: r.pinned_at }]));
}

/** Records that the caller has seen a session through a finished-turn seq (0 marks a first open). */
export const SEEN = withAuth<SeenRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const read = await readBody(req);
  if (!read.ok) return read.response;
  const seq = read.body.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return errorResponse("invalid_seq", 400);

  const { error } = await serviceClient.rpc("mark_session_seen", { p_user_id: caller.userId, p_workspace_id: workspaceId, p_session_id: sessionId, p_seq: seq });
  if (error) return knownDbError(error.message) ?? errorResponse("session_seen_failed", 500, error, workspaceId, sessionId);
  return new Response(null, { status: 204 });
});

/** Pins or unpins a session for the caller only. Pins are personal and keep the order they were made in. */
export const PIN = withAuth<PinRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const read = await readBody(req);
  if (!read.ok) return read.response;
  const pinned = read.body.pinned;
  if (typeof pinned !== "boolean") return errorResponse("invalid_pinned", 400);

  const { data, error } = await serviceClient.rpc("set_session_pinned", { p_user_id: caller.userId, p_workspace_id: workspaceId, p_session_id: sessionId, p_pinned: pinned });
  if (error) return knownDbError(error.message) ?? errorResponse("session_pin_failed", 500, error, workspaceId, sessionId);
  return Response.json({ pinned_at: (data as string | null) ?? null });
});

export const LIST = withAuth<WorkspaceRequest>(async (req, caller) => {
  const denied = await authorize(req.params.id, caller.userId);
  if (denied) return denied;

  const { data, error } = await serviceClient
    .from("sessions")
    .select(SESSION_COLUMNS)
    .eq("workspace_id", req.params.id)
    .eq("session_type", "interactive")
    .is("deleted_at", null)
    // Home has its own screen. No Home session is listed, and dropping them before the limit keeps them from pushing out real sessions.
    .eq("is_home", false)
    .order("started_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(LIST_LIMIT);
  if (error) return errorResponse("sessions_lookup_failed", 500, error, req.params.id);

  const rows = (data ?? []) as SessionRow[];
  const named = await withOwnerNames(req.params.id, rows, caller.userId);
  if (named instanceof Response) return named;
  const state = await loadViewerState(caller.userId, rows.map((s) => s.id));
  if (state instanceof Error) return errorResponse("session_viewer_state_lookup_failed", 500, state, req.params.id);
  const sessions = named.sessions.map((s) => ({ ...s, seen_through_seq: state.get(s.id)?.seen_through_seq ?? null, pinned_at: state.get(s.id)?.pinned_at ?? null }));
  return Response.json({ sessions, startOptions: { userId: caller.userId } });
});

/** A cloud session starts its first run in a sandbox now. A failure ends the session, and the response says why. */
async function createCloudSession(workspaceId: string, ownerUserId: string, body: Record<string, unknown>): Promise<Response> {
  // A chat that continues a routine run uses the routine's own harness when a cloud session can run it, and Claude otherwise.
  const seed = body.seed as { kind?: unknown; sessionId?: unknown } | null | undefined;
  if (body.harness === undefined && seed?.kind === "routine_run" && typeof seed.sessionId === "string") {
    const { data } = await serviceClient.from("sessions").select("harness").eq("id", seed.sessionId).eq("workspace_id", workspaceId).maybeSingle<{ harness: string | null }>();
    if (data?.harness && cloudCredentialSupported(data.harness)) body = { ...body, harness: data.harness };
  }
  const parsed = parseCloudStart(body, { workspaceId, ownerUserId });
  if (!parsed.ok) return Response.json({ ok: false, error: parsed.error }, { status: 400 });

  let deps: ReturnType<typeof productionStartDeps>;
  try {
    deps = productionStartDeps();
  } catch (error) {
    await recordError({ workspaceId, operation: "session", code: "sandbox_config_invalid", message: "The sandbox settings for cloud sessions are missing or invalid", error });
    return Response.json({ ok: false, error: "sandbox_not_configured" }, { status: 500 });
  }

  // The client opens the session as soon as the row exists. The sandbox boots behind it, and a failure ends the session.
  const started = await beginCloudSession(parsed.input, deps);
  if (!started.ok) return Response.json({ ok: false, error: started.error }, { status: started.status });
  started.launch.catch((error) =>
    recordError({ workspaceId, sessionId: started.sessionId, operation: "session", code: "cloud_launch_unhandled", message: "Launching a cloud session failed outside its own error handling", error }),
  );

  const { data, error } = await serviceClient.from("sessions").select(SESSION_COLUMNS).eq("id", started.sessionId).maybeSingle<SessionRow>();
  if (error || !data) return errorResponse("session_lookup_failed", 500, error, workspaceId, started.sessionId);
  return Response.json({ ok: true, session: data }, { status: 201 });
}

export const CREATE = withAuth<WorkspaceRequest>(async (req, caller) => {
  const denied = await authorize(req.params.id, caller.userId);
  if (denied) return denied;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const { body } = parsed;

  if (body.runtime !== undefined && body.runtime !== "local") {
    if (body.runtime === "cloud") return createCloudSession(req.params.id, caller.userId, body);
    return errorResponse("unknown_runtime", 400);
  }

  const hostId = optionalString(body.hostId, 200);
  if (!hostId) return errorResponse("missing_host_id", 400);

  const harness = body.harness ?? DEFAULT_HARNESS_ID;
  if (!isHarnessId(harness)) return errorResponse("unknown_harness", 400);
  // A desktop from before adapters were recorded sends none; it gets the harness's live-session adapter.
  const adapter = body.adapterId === undefined ? interactiveAdapterFor(harness) : getAdapter(typeof body.adapterId === "string" ? body.adapterId : null);
  if (!adapter || adapter.harness !== harness || adapter.kind !== "interactive" || !adapterSupportsTarget(adapter, "host")) return errorResponse("unknown_adapter", 400);
  const model = optionalString(body.model, 100);
  if (!isKnownModel(harness, model)) return errorResponse("unknown_model", 400);
  const reasoningEffort = optionalString(body.reasoningEffort, 20);
  if (!isEffortFor(harness, model, reasoningEffort)) return errorResponse("unknown_reasoning_effort", 400);

  const previousSessionId = optionalString(body.previousSessionId, 100);
  if (previousSessionId) {
    const previous = await loadOwnedSession(req.params.id, previousSessionId, caller.userId);
    if (!previous.ok) return previous.response;
    if (previous.session.host_id !== hostId) return errorResponse("foreign_host", 403);
  }

  const permissionMode = body.permissionMode;
  const approvalMode = body.approvalMode;
  if (permissionMode !== undefined && (typeof permissionMode !== "string" || ![...harnessModeValues(harness, "permission"), ...(harness === "claude" ? CLAUDE_LAUNCH_ONLY_MODES : [])].includes(permissionMode))) return errorResponse("invalid_mode", 400);
  if (approvalMode !== undefined && (typeof approvalMode !== "string" || !harnessModeValues(harness, "approval").includes(approvalMode))) return errorResponse("invalid_mode", 400);
  const fields = {
      workspace_id: req.params.id,
      owner_user_id: caller.userId,
      host_id: hostId,
      harness,
      harness_version: optionalString(body.harnessVersion, 100),
      ...(typeof permissionMode === "string" ? { permission_mode: permissionMode } : {}),
      ...(typeof approvalMode === "string" ? { approval_mode: approvalMode } : {}),
      previous_session_id: previousSessionId,
      host_name: optionalString(body.hostName, 200),
      folder_name: optionalString(body.folderName, 200),
      git_remote: optionalString(body.gitRemote, 500),
      model,
      reasoning_effort: reasoningEffort,
      native_session_id: optionalString(body.nativeSessionId, 200),
      execution_target: "host",
      adapter_id: adapter.id,
    };
  if (body.firstMessage !== undefined) {
    const checked = validateSessionMessage(body.firstMessage);
    if (!checked.ok) return errorResponse(checked.error, 400);
    if (!isStartId(body.startRequestId)) return errorResponse("invalid_start_request", 400);
    const fingerprint = startFingerprint({ ...fields, native_session_id: undefined, harness_version: undefined, folderIdentity: body.folderIdentity ?? null }, checked.text);
    try {
      const created = await createSessionAndQueueFirstMessage(serviceClient, { ...fields, id: body.startRequestId }, body.deferFirstMessage === true ? null : checked.text, fingerprint);
      return Response.json({ ok: true, ...created }, { status: created.created ? 201 : 200 });
    } catch (error) {
      const code = error instanceof Error ? error.message : "session_create_failed";
      return knownDbError(code) ?? errorResponse("start_outcome_unknown", 502, error, req.params.id);
    }
  }
  const { data, error } = await serviceClient.from("sessions").insert(fields).select(SESSION_COLUMNS).single<SessionRow>();
  if (error || !data) return errorResponse("session_create_failed", 500, error, req.params.id);

  return Response.json({ ok: true, session: data }, { status: 201 });
});

const LINK_COLUMNS = "id, title, folder_name, is_home, owner_user_id";
type SessionLink = Pick<SessionRow, "id" | "title" | "folder_name">;
type SessionLinkRow = SessionLink & { is_home: boolean; owner_user_id: string };

/** A linked session as the viewer may see it: a Home session is its owner's alone, so anyone else sees no link. */
const visibleLink = (row: SessionLinkRow | null, viewerId: string): SessionLink | null =>
  row && !(row.is_home && row.owner_user_id !== viewerId) ? { id: row.id, title: row.title, folder_name: row.folder_name } : null;

/**
 * Who started a session another session's agent started. Its parent's title shows only to someone who may read the
 * parent: anyone else is told Draft started it, so a teammate cannot learn that a private Home exists.
 */
export async function loadSessionStartedBy(workspaceId: string, sessionId: string, viewerId: string, parentSessionId?: string | null) {
  // A caller that already holds the session row passes its parent (null included) and saves a round trip.
  let parentId = parentSessionId;
  if (parentId === undefined) {
    const { data, error } = await serviceClient.from("sessions").select("parent_session_id").eq("id", sessionId).eq("workspace_id", workspaceId).maybeSingle<{ parent_session_id: string | null }>();
    if (error) return { ok: false as const, error };
    parentId = data?.parent_session_id ?? null;
  }
  if (!parentId) return { ok: true as const, started_by: null };
  const parent = await canReadParent(serviceClient, workspaceId, viewerId, parentId);
  return { ok: true as const, started_by: parent ? { id: parent.id, title: parent.title } : ({ started_by: "Draft" } as const) };
}

/** The session this one continues, and the one that continues it after a /clear, as the viewer may see them. */
export async function loadSessionLinks(workspaceId: string, session: SessionRow, viewerId: string) {
  const previous = session.previous_session_id
    ? serviceClient.from("sessions").select(LINK_COLUMNS).eq("id", session.previous_session_id).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle<SessionLinkRow>()
    : null;
  const next =
    session.status === "ended" && session.end_reason === "cleared"
      ? serviceClient.from("sessions").select(LINK_COLUMNS).eq("previous_session_id", session.id).eq("workspace_id", workspaceId).is("deleted_at", null).order("started_at", { ascending: false }).limit(1).maybeSingle<SessionLinkRow>()
      : null;
  const [previousResult, nextResult] = await Promise.all([previous, next]);
  const failed = previousResult?.error ?? nextResult?.error;
  if (failed) return errorResponse("session_lookup_failed", 500, failed, workspaceId, session.id);
  return { previous_session: visibleLink(previousResult?.data ?? null, viewerId), next_session: visibleLink(nextResult?.data ?? null, viewerId) };
}

// A cloud host reads its own session at startup. Its run token binds it to this session,
// so it skips the membership check and reads as the owner.
export const EVENTS = withHostAuth<EventsRequest>(async (req, caller) => {
  const viewerId = caller.kind === "user" ? caller.userId : caller.ownerUserId;
  const { id: workspaceId, sessionId } = req.params;
  const params = new URL(req.url).searchParams;
  const after = Math.max(0, Number(params.get("after")) || 0);
  const limit = Math.min(MAX_EVENTS_PAGE, Math.max(1, Number(params.get("limit")) || EVENTS_PAGE_SIZE));

  const [denied, { data: session, error: sessionError }, { data: events, error: eventsError }, viewerInputs] = await Promise.all([
    caller.kind === "user" ? authorize(workspaceId, caller.userId).then((denied) => denied ?? denyForeignHome(workspaceId, sessionId, caller.userId)) : null,
    serviceClient.from("sessions").select(SESSION_COLUMNS).eq("id", sessionId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle<SessionRow>(),
    serviceClient
      .from("session_events")
      .select("seq, source_id, kind, payload, created_at")
      .eq("session_id", sessionId)
      .eq("workspace_id", workspaceId)
      .gt("seq", after)
      .order("seq", { ascending: true })
      .limit(limit),
    loadViewerInputs(workspaceId, sessionId, viewerId),
  ]);
  if (denied) return denied;
  if (sessionError) return errorResponse("session_lookup_failed", 500, sessionError, workspaceId, sessionId);
  if (!session) return errorResponse("session_not_found", 404);
  if (eventsError) return errorResponse("events_lookup_failed", 500, eventsError, workspaceId, sessionId);
  if (!viewerInputs.ok) return errorResponse("inputs_lookup_failed", 500, viewerInputs.error, workspaceId, sessionId);

  const rows = (events ?? []) as Partial<SessionEventRow>[];
  const [links, authors, recent, files, startedBy, resumable] = await Promise.all([
    loadSessionLinks(workspaceId, session, viewerId),
    loadTurnAuthors(workspaceId, sessionId, rows, viewerId),
    loadRecentAuthors(workspaceId, sessionId),
    loadTurnAttachments(workspaceId, sessionId, rows),
    loadSessionStartedBy(workspaceId, sessionId, viewerId),
    resumableSessionIds(serviceClient, workspaceId, [session], viewerId).then((ids) => ({ ok: true as const, ids }), (error: unknown) => ({ ok: false as const, error })),
  ]);
  if (links instanceof Response) return links;
  if (!resumable.ok) return errorResponse("session_lookup_failed", 500, resumable.error, workspaceId, sessionId);
  if (!startedBy.ok) return errorResponse("session_lookup_failed", 500, startedBy.error, workspaceId, sessionId);
  if (!authors.ok) return errorResponse("inputs_lookup_failed", 500, authors.error, workspaceId, sessionId);
  if (!files.ok) return errorResponse("inputs_lookup_failed", 500, files.error, workspaceId, sessionId);
  if (!recent.ok) return errorResponse("inputs_lookup_failed", 500, recent.error, workspaceId, sessionId);

  const authorIds = [
    ...new Set([
      viewerId,
      session.owner_user_id,
      ...authors.bySeq.values(),
      ...recent.rows.map((r) => r.author_user_id),
      ...viewerInputs.inputs.map((i) => i.author_user_id),
    ]),
  ];
  const names = await loadDisplayNames(serviceClient, authorIds, []);
  if (!names.ok) return errorResponse(names.code, 500, names.detail, workspaceId, sessionId);
  const withAuthors = rows.map((e) => {
    if (e.kind !== "user_message") return e;
    const authorId = authors.bySeq.get(e.seq as number) ?? null;
    const attachments = files.bySeq.get(e.seq as number);
    const source = authors.sourceBySeq.get(e.seq as number);
    return { ...e, author_user_id: authorId, author_name: source ? "Draft" : authorId ? (names.users.get(authorId) ?? null) : null, ...(attachments ? { attachments } : {}), ...(source ? { source } : {}) };
  });
  // The name saved with a waiting message is from send time. The current one wins.
  const inputs = viewerInputs.inputs.map((i) => ({ ...i, author_name: names.users.get(i.author_user_id) ?? i.author_name }));
  const authorList = recent.rows.map((r) => ({ seq: r.consumed_seq, author_user_id: r.author_user_id, author_name: names.users.get(r.author_user_id) ?? null }));
  return Response.json({
    session: { ...session, owner_name: names.users.get(session.owner_user_id) ?? null, mine: session.owner_user_id === viewerId, can_resume: resumable.ids.has(sessionId), ...links, started_by: startedBy.started_by },
    viewer: { id: viewerId, name: names.users.get(viewerId) ?? "A teammate" },
    events: withAuthors,
    inputs,
    authors: authorList,
  });
});

const RECENT_AUTHORS_LIMIT = 20;

/** Who sent the latest messages Claude took, newest first, for labelling a session's recent turns. */
export async function loadRecentAuthors(workspaceId: string, sessionId: string) {
  const { data, error } = await serviceClient
    .from("session_inputs")
    .select("consumed_seq, author_user_id")
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("kind", "message")
    .not("consumed_seq", "is", null)
    .order("consumed_seq", { ascending: false })
    .limit(RECENT_AUTHORS_LIMIT);
  if (error) return { ok: false as const, error };
  return { ok: true as const, rows: (data ?? []) as { consumed_seq: number; author_user_id: string }[] };
}

/** Where a message came from when Draft wrote it: the result of a session the reader asked to watch. */
export type TurnSource = import("draft-core/live-sessions").MessageSource;

/** Who sent each user turn that came through Draft, by event seq. A turn typed in the terminal has no entry. */
/** Who sent each turn and, for a message Draft wrote, its source. A lead's name shows only to a viewer who may read the lead. */
export async function loadTurnAuthors(workspaceId: string, sessionId: string, events: { seq?: number; kind?: string }[], viewerId: string) {
  const seqs = events.filter((e) => e.kind === "user_message").map((e) => e.seq as number);
  const bySeq = new Map<number, string>();
  const sourceBySeq = new Map<number, TurnSource>();
  if (seqs.length === 0) return { ok: true as const, bySeq, sourceBySeq };
  const { data, error } = await serviceClient
    .from("session_inputs")
    .select("consumed_seq, author_user_id, payload")
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("kind", "message")
    .in("consumed_seq", seqs);
  if (error) return { ok: false as const, error };
  for (const row of (data ?? []) as { consumed_seq: number; author_user_id: string; payload: { source?: Record<string, unknown> } }[]) {
    bySeq.set(row.consumed_seq, row.author_user_id);
    const source = row.payload?.source;
    if ((source?.type === "watch_result" || source?.type === "watch_waiting") && typeof source.childSessionId === "string") sourceBySeq.set(row.consumed_seq, { type: source.type, childSessionId: source.childSessionId });
    else if (source?.type === "peer_message" && typeof source.fromSessionId === "string" && typeof source.fromName === "string") sourceBySeq.set(row.consumed_seq, { type: "peer_message", fromSessionId: source.fromSessionId, fromName: source.fromName });
    else if (source?.type === "team_update" && typeof source.sessionId === "string" && typeof source.name === "string") sourceBySeq.set(row.consumed_seq, { type: "team_update", sessionId: source.sessionId, name: source.name });
    else if (source?.type === "delegated_task" && typeof source.fromSessionId === "string") sourceBySeq.set(row.consumed_seq, { type: "delegated_task", fromSessionId: source.fromSessionId, fromName: "Draft" });
  }
  const leads = [...new Set([...sourceBySeq.values()].flatMap((s) => (s.type === "delegated_task" ? [s.fromSessionId] : [])))];
  const labels = new Map(await Promise.all(leads.map(async (id) => {
    const lead = await canReadParent(serviceClient, workspaceId, viewerId, id);
    return [id, lead ? peerLabel(lead) : "Draft"] as const;
  })));
  for (const [seq, s] of sourceBySeq) if (s.type === "delegated_task") sourceBySeq.set(seq, { ...s, fromName: labels.get(s.fromSessionId) ?? "Draft" });
  return { ok: true as const, bySeq, sourceBySeq };
}

function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim())?.trim().slice(0, TITLE_MAX_CHARS) ?? "";
}

export const LINES = withHostAuth<LinesRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const { body } = parsed;

  const target = hostIdFor(caller, optionalString(body.hostId, 200));
  if (!target.ok) return target.response;
  const hostId = target.hostId;
  if (!hostId) return errorResponse("missing_host_id", 400);
  if (!Array.isArray(body.lines) || body.lines.length > MAX_LINES_PER_POST || !body.lines.every(isIncomingLine)) {
    return errorResponse("invalid_lines", 400);
  }

  const incoming = body.lines as IncomingLine[];
  for (const line of incoming) {
    if ("oversizeBytes" in line) {
      // Stored error rows keep the `file` and `offset` keys they were written with.
      void recordError({
        workspaceId,
        sessionId,
        operation: "session",
        message: "Session line too large to forward",
        code: "line_too_large",
        detail: { file: line.stream, offset: line.position, bytes: line.oversizeBytes },
      });
    }
  }
  const adapter = interactiveAdapterFor(owned.session.harness);
  if (!adapter) {
    void recordError({ workspaceId, sessionId, operation: "session", message: "Session harness is not supported", code: "unsupported_agent", detail: { harness: owned.session.harness } });
    return errorResponse("unsupported_agent", 409);
  }
  const events = incoming
    .flatMap((line) => eventsForAdapter(adapter.id, line))
    .map((event) => ({ source_id: event.sourceId, kind: event.kind, payload: stripNul(event.payload) }));

  // A cloud session runs on the workspace's login. When Claude says it stopped working, the person who saved it is told.
  if (caller.kind === "cloud_host" && owned.session.harness === "claude" && claudeLoginFailed(incoming)) void reportCloudSessionLoginFailure(serviceClient, workspaceId, sessionId);

  const firstPrompt = events.find((e) => e.kind === "user_message" && !(e.payload as { agent_id?: string }).agent_id);
  let lastSeq = owned.session.last_seq;
  let inserted = 0;
  if (events.length > 0) {
    const { data, error } = await serviceClient.rpc("append_session_events", {
      p_session_id: sessionId,
      p_workspace_id: workspaceId,
      p_host_id: hostId,
      p_events: events,
    });
    if (error) {
      return knownDbError(error.message) ?? errorResponse("append_failed", 500, error, workspaceId, sessionId);
    }
    ({ last_seq: lastSeq, inserted } = data as { last_seq: number; inserted: number });
    if (inserted > 0) trace("event_committed", { sessionId, seq: lastSeq }, { count: inserted });
    if (inserted > 0 && firstPrompt) await matchConsumedInputs(workspaceId, sessionId, owned.session.last_seq, lastSeq);
    if (inserted > 0 && events.some((event) => event.kind === "turn_settled")) notifyWatches(workspaceId, sessionId);
  } else if (owned.session.host_id !== hostId) {
    return errorResponse("foreign_host", 403);
  }

  const nativeSessionId = optionalString(body.nativeSessionId, 200);
  const rawNativeTitle = latestNativeTitle(incoming, TITLE_MAX_CHARS);
  const nativeTitle = rawNativeTitle && stripNul(rawNativeTitle);
  if (nativeTitle) {
    if (nativeTitle !== owned.session.title) await serviceClient.from("sessions").update({ title: nativeTitle }).eq("id", sessionId);
  } else if (owned.session.title === null && firstPrompt) {
    const title = firstLine(stripAttachedLines(splitAuthor((firstPrompt.payload as { text: string }).text).text));
    if (title) await serviceClient.from("sessions").update({ title }).eq("id", sessionId).is("title", null);
  }
  if (owned.session.native_session_id === null && nativeSessionId) {
    await serviceClient.from("sessions").update({ native_session_id: nativeSessionId }).eq("id", sessionId).is("native_session_id", null);
  }

  return Response.json({ ok: true, last_seq: lastSeq, inserted });
});

const REPORTED_PERMISSION_MODES = [...harnessModeValues("claude", "permission"), ...CLAUDE_LAUNCH_ONLY_MODES];
const APPROVAL_MODES = harnessModeValues("codex", "approval");

/** A mode the host reports, or null for anything unknown, which leaves the saved mode as it is. */
const reportedMode = (value: unknown, allowed: string[]): string | null => (typeof value === "string" && allowed.includes(value) ? value : null);

/** Saves the model and effort a host reports. Returns an error response, or null when nothing was wrong or sent. */
async function reportedAgent(sessionId: string, workspaceId: string, hostId: string, body: Record<string, unknown>): Promise<Response | null> {
  if (!("model" in body) && !("reasoningEffort" in body)) return null;
  const { data: session } = await serviceClient.from("sessions").select("harness, model, reasoning_effort").eq("id", sessionId).eq("workspace_id", workspaceId).eq("host_id", hostId).maybeSingle<{ harness: string; model: string | null; reasoning_effort: string | null }>();
  if (!session) return null;
  const model = "model" in body ? optionalString(body.model, 100) : session.model;
  const effort = "reasoningEffort" in body ? optionalString(body.reasoningEffort, 20) : session.reasoning_effort;
  if (!isKnownModel(session.harness, model) || !isEffortFor(session.harness, model, effort)) return null;
  if (model === session.model && effort === session.reasoning_effort) return null;
  const { error } = await serviceClient.from("sessions").update({ model, reasoning_effort: effort }).eq("id", sessionId).eq("workspace_id", workspaceId).eq("host_id", hostId);
  return error ? errorResponse("heartbeat_failed", 500, error, workspaceId, sessionId) : null;
}

/** The host says it is alive. A session marked host_offline returns to live. */
export const HEARTBEAT = withHostAuth<HeartbeatRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const member = await authorizeHostMember(workspaceId, caller);
  if (!member.ok) return member.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const target = hostIdFor(caller, optionalString(parsed.body.hostId, 200));
  if (!target.ok) return target.response;
  const hostId = target.hostId;
  if (!hostId) return errorResponse("missing_host_id", 400);

  const { data, error } = await serviceClient.rpc("heartbeat_session", {
    p_session_id: sessionId,
    p_workspace_id: workspaceId,
    p_host_id: hostId,
    p_harness_version: optionalString(parsed.body.harnessVersion, 100),
    p_permission_mode: reportedMode(parsed.body.permissionMode, REPORTED_PERMISSION_MODES),
    p_approval_mode: reportedMode(parsed.body.approvalMode, APPROVAL_MODES),
  });
  if (error) return knownDbError(error.message) ?? errorResponse("heartbeat_failed", 500, error, workspaceId, sessionId);

  const readyRequestId = optionalString(parsed.body.readyRequestId, 36);
  if (readyRequestId) {
    const { error: readyError } = await serviceClient.from("sessions").update({ last_failure: null })
      .eq("id", sessionId).eq("workspace_id", workspaceId).eq("host_id", hostId)
      .eq("resume_request_id", readyRequestId).in("status", ["live", "starting", "host_offline"]);
    if (readyError) return errorResponse("session_ready_failed", 500, readyError, workspaceId, sessionId);
  }

  // A cloud host keeps its harness's login for as long as it beats. When the lease is gone, another run holds the login, and
  // the host must stop using it. The answer carries a header the host's service layer reads.
  const leaseLost = caller.kind === "cloud_host" && (await renewLoginLease(workspaceId, sessionId, caller.runId)) === "lost";
  const withLease = (response: Response): Response => {
    if (leaseLost) response.headers.set(LOGIN_LEASE_HEADER, "lost");
    return response;
  };

  // The host says which model and effort it ended up on. The session's own host machine is the only one that may.
  const agent = await reportedAgent(sessionId, workspaceId, hostId, parsed.body);
  if (agent) return withLease(agent);
  return withLease(Response.json({ ok: true, status: data }));
});

/** Extends the run's lease on its harness's login. A failed renewal is recorded and counts as renewed: the next beat tries again. */
async function renewLoginLease(workspaceId: string, sessionId: string, runId: string): Promise<"renewed" | "lost" | "none"> {
  try {
    const { data, error } = await serviceClient.from("sessions").select("harness").eq("id", sessionId).eq("workspace_id", workspaceId).maybeSingle();
    if (error) throw error;
    const harness = (data as { harness: string | null } | null)?.harness;
    return harness ? await renewCloudLease(serviceClient, workspaceId, harness, runId) : "none";
  } catch (error) {
    await recordError({ workspaceId, sessionId, agentRunId: runId, operation: "session", code: "login_lease_renew_failed", message: "Renewing the login lease of a cloud session failed", error });
    return "renewed";
  }
}

export const END = withHostAuth<EndRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const target = hostIdFor(caller, optionalString(parsed.body.hostId, 200));
  if (!target.ok) return target.response;
  if (target.hostId !== owned.session.host_id) return errorResponse("foreign_host", 403);

  const requestId = optionalString(parsed.body.requestId, 36);
  if (requestId && requestId !== owned.session.resume_request_id) return errorResponse("stale_resume_attempt", 409);

  const reason = optionalString(parsed.body.reason, 100) ?? "ended";
  const { error } = await serviceClient
    .from("sessions")
    .update({ status: "ended", ended_at: new Date().toISOString(), end_reason: reason, open_approval_count: 0 })
    .eq("id", sessionId)
    .neq("status", "ended");
  if (error) return errorResponse("session_end_failed", 500, error, workspaceId, sessionId);
  await failQueuedInputs(sessionId, reason === "cleared" ? "session_cleared" : "session_ended");
  notifyWatches(workspaceId, sessionId);
  if (caller.kind === "cloud_host") {
    const closed = await closeCloudRun(caller.runId, reason);
    if (!closed.ok) return errorResponse("run_close_failed", 500, closed.error, workspaceId, sessionId);
  }

  return Response.json({ ok: true });
});

const FAILED_END_REASONS = new Set(["host_failed", "launch_failed", "seed_failed", "resume_failed"]);

/** Closes the run of a cloud host that ended its session, so no run stays active after its machine exits. */
async function closeCloudRun(runId: string, reason: string): Promise<{ ok: true } | { ok: false; error: unknown }> {
  const failed = FAILED_END_REASONS.has(reason);
  const { error } = await serviceClient
    .from("agent_runs")
    .update({ status: failed ? "failed" : "succeeded", completed_at: new Date().toISOString(), ...(failed ? { failure_code: reason, failure_detail: "The cloud host ended its session" } : {}) })
    .eq("id", runId)
    .in("status", ACTIVE_AGENT_RUN_STATUSES as unknown as string[]);
  return error ? { ok: false, error } : { ok: true };
}

/**
 * The cloud host says its session is idle and it is stopping. A waiting input refuses the sleep (409 inputs_pending),
 * and the run stays active so the host can deliver it. Otherwise the run succeeds and the session sleeps, in one
 * transaction. A repeat from the same run after the commit answers 200 again, which is how a host that lost the
 * response finds out; the run, not the session's status, decides. The commit finishes the run, so this route is the one
 * host route that accepts a finished run's token. The database still refuses a finished run that never committed a sleep.
 */
export const HOST_SLEEP = withHostAuth<HostSleepRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  if (caller.kind !== "cloud_host") return errorResponse("cloud_host_only", 403);
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const target = hostIdFor(caller, optionalString(parsed.body.hostId, 200));
  if (!target.ok) return target.response;

  // The final checkpoint goes before the sleep commits, while the run still holds the login. A failed or stale one does not
  // stop the sleep: the host keeps the newest login on its volume, and the next boot reads that.
  await checkpointFromHost(workspaceId, sessionId, owned.session.harness, caller.runId, parsed.body);

  const outcome = await sleepCloudSession(
    { workspaceId, sessionId, runId: caller.runId },
    { client: serviceClient, wake: (session) => wakeCloudSession(session, productionStartDeps()) },
  );
  switch (outcome) {
    case "sleeping":
      return Response.json({ ok: true, status: "sleeping" });
    case "inputs_pending":
      return errorResponse("inputs_pending", 409);
    case "session_ended":
      return errorResponse("session_ended", 409);
    case "session_changed":
      return errorResponse("session_changed", 409);
    case "failed":
      return Response.json({ ok: false, error: "session_sleep_failed" }, { status: 500 });
  }
}, { allowFinishedRun: true });

async function checkpointFromHost(workspaceId: string, sessionId: string, harness: string | null, runId: string, body: Record<string, unknown>): Promise<"saved" | "unchanged" | "stale" | "none" | "skipped"> {
  const revision = body.loginRevision;
  if (!harness || body.login === undefined || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return "skipped";
  try {
    return await checkpointCloudLogin(serviceClient, workspaceId, harness, runId, revision, body.login);
  } catch (error) {
    await recordError({ workspaceId, sessionId, agentRunId: runId, operation: "session", code: "login_checkpoint_failed", message: "Keeping the refreshed login of a cloud session failed", error });
    return "skipped";
  }
}

/** The cloud host sends its harness's refreshed login while it runs, so a crash after a refresh does not lose it. */
export const HOST_LOGIN = withHostAuth<HostSleepRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  if (caller.kind !== "cloud_host") return errorResponse("cloud_host_only", 403);
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;
  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const outcome = await checkpointFromHost(workspaceId, sessionId, owned.session.harness, caller.runId, parsed.body);
  if (outcome === "skipped") return errorResponse("invalid_login_checkpoint", 400);
  return Response.json({ ok: true, outcome });
});

/**
 * Hides the owner's session from every viewer. A live session ends first, so its host stops.
 * Nothing on the owner's computer is removed.
 */
export const DELETE = withAuth<DeleteRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeOwned(workspaceId, sessionId, caller.userId);
  if (!owned.ok) return owned.response;
  if (owned.session.session_type !== "interactive") return errorResponse("routine_read_only", 409);

  const now = new Date().toISOString();
  const ending = owned.session.status === "ended" ? {} : { status: "ended", ended_at: now, end_reason: "deleted", open_approval_count: 0 };
  const { error } = await serviceClient.from("sessions").update({ ...ending, deleted_at: now }).eq("id", sessionId).is("deleted_at", null);
  if (error) return errorResponse("session_delete_failed", 500, error, workspaceId, sessionId);
  await failQueuedInputs(sessionId, "session_ended");
  const snapshotKey = snapshotKeyOf(owned.session.seed);
  if (snapshotKey) await discardSnapshot(storageSnapshotStore(serviceClient), snapshotKey, { client: serviceClient, workspaceId, sessionId });

  return Response.json({ ok: true });
});

/** The owner continues an ended session on the computer it ran on. It is the same session, live again. */
export const REOPEN = withAuth<ReopenRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeOwned(workspaceId, sessionId, caller.userId);
  if (!owned.ok) return owned.response;

  // A cloud session resumes through RESUME_CLOUD, which wakes it on its kept disk.
  if (owned.session.execution_target === "sandbox") return errorResponse("cloud_session_ended", 409);

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  if (optionalString(parsed.body.hostId, 200) !== owned.session.host_id) return errorResponse("foreign_host", 403);

  const requestId = optionalString(parsed.body.requestId, 36);
  if (requestId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return errorResponse("invalid_request_id", 400);
  const { session } = owned;
  if (session.session_type !== "interactive") return errorResponse("routine_read_only", 409);
  if (session.status !== "ended") {
    if (requestId && session.resume_request_id !== requestId) return errorResponse("session_already_running", 409);
    return Response.json({ ok: true, session });
  }
  if (session.end_reason === "cleared") return errorResponse("session_cleared", 409);

  const { data, error } = await serviceClient
    .from("sessions")
    .update({ status: "live", ended_at: null, end_reason: null, resume_request_id: requestId, last_seen: new Date().toISOString() })
    .eq("id", sessionId)
    .eq("status", "ended")
    .select(SESSION_COLUMNS)
    .maybeSingle<SessionRow>();
  if (error) return errorResponse("session_reopen_failed", 500, error, workspaceId, sessionId);
  if (requestId && !data) return errorResponse("session_already_running", 409);
  return Response.json({ ok: true, session: data ?? { ...session, status: "live" } });
});

/**
 * The owner resumes an ended cloud session on its kept disk: it goes back to sleep, and a wake starts its next run.
 * The answer comes once the wake is claimed. A boot that fails later puts the session back to sleep with a failed run.
 */
export const RESUME_CLOUD = withAuth<ResumeCloudRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeOwned(workspaceId, sessionId, caller.userId);
  if (!owned.ok) return owned.response;
  if (owned.session.execution_target !== "sandbox") return errorResponse("not_cloud_session", 409);

  const revived = await reviveAndWake(workspaceId, sessionId, caller.userId);
  if (revived instanceof Response) return revived;

  const { data, error } = await serviceClient.from("sessions").select(SESSION_COLUMNS).eq("id", sessionId).maybeSingle<SessionRow>();
  if (error || !data) return errorResponse("session_lookup_failed", 500, error, workspaceId, sessionId);
  return Response.json({ ok: true, session: { ...data, mine: true, can_resume: false } });
});

export const RAW_UPLOAD_URLS = withHostAuth<RawRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const target = hostIdFor(caller, optionalString(parsed.body.hostId, 200));
  if (!target.ok) return target.response;
  if (target.hostId !== owned.session.host_id) return errorResponse("foreign_host", 403);

  const files = parsed.body.files;
  if (!Array.isArray(files) || files.length === 0 || files.length > 200 || !files.every((f) => typeof f === "string" && RAW_FILE.test(f))) {
    return errorResponse("invalid_files", 400);
  }

  const uploads = [];
  for (const file of files as string[]) {
    const objectPath = `${workspaceId}/${sessionId}/${file}.gz`;
    const { data, error } = await serviceClient.storage.from(RAW_BUCKET).createSignedUploadUrl(objectPath, { upsert: true });
    if (error || !data) return errorResponse("upload_url_failed", 500, error, workspaceId, sessionId);
    uploads.push({ file, signedUrl: data.signedUrl });
  }
  return Response.json({ ok: true, uploads });
});

export const RAW_UPLOAD_COMPLETE = withHostAuth<RawCompleteRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const target = hostIdFor(caller, optionalString(parsed.body.hostId, 200));
  if (!target.ok) return target.response;
  if (target.hostId !== owned.session.host_id) return errorResponse("foreign_host", 403);

  const prefix = `${workspaceId}/${sessionId}`;
  const { data: objects, error: listError } = await serviceClient.storage.from(RAW_BUCKET).list(prefix);
  if (listError) return errorResponse("raw_list_failed", 500, listError, workspaceId, sessionId);
  const required = owned.session.harness === "codex" ? CODEX_ROLLOUT_OBJECT : RAW_SESSION_FILE;
  if (!objects?.some((o) => o.name === required)) return errorResponse("raw_not_uploaded", 409);

  const { error } = await serviceClient
    .from("sessions")
    .update({ raw_storage_path: `${prefix}/`, raw_uploaded_at: new Date().toISOString() })
    .eq("id", sessionId);
  if (error) return errorResponse("raw_record_failed", 500, error, workspaceId, sessionId);

  return Response.json({ ok: true });
});

/** Signed links to a Codex session's backup, for a host that started on an empty volume. The host names no path, only the two backup files. */
export const RAW_DOWNLOAD_URLS = withHostAuth<RawDownloadRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;
  if (owned.session.harness !== "codex") return errorResponse("raw_restore_unsupported", 409);

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const target = hostIdFor(caller, optionalString(parsed.body.hostId, 200));
  if (!target.ok) return target.response;
  if (target.hostId !== owned.session.host_id) return errorResponse("foreign_host", 403);

  const bucket = serviceClient.storage.from(RAW_BUCKET);
  const downloads: Array<{ file: string; signedUrl: string }> = [];
  for (const [file, object] of [["codex-rollout.jsonl", CODEX_ROLLOUT_OBJECT], ["codex-rollout-meta.json", CODEX_ROLLOUT_META_OBJECT]] as const) {
    const { data, error } = await bucket.createSignedUrl(`${workspaceId}/${sessionId}/${object}`, 300);
    if (error || !data) return Response.json({ ok: true, downloads: [] });
    downloads.push({ file, signedUrl: data.signedUrl });
  }
  return Response.json({ ok: true, downloads });
});

/** The harnesses a cloud session can start on in this deployment, so a client offers only those. */
export const CLOUD_HARNESSES = withAuth<WorkspaceRequest>(async (req, caller) => {
  const denied = await authorize(req.params.id, caller.userId);
  if (denied) return denied;
  const harnesses = HARNESSES.map((harness) => harness.id).filter((id) => {
    const adapter = interactiveAdapterFor(id);
    return !!adapter && adapterSupportsTarget(adapter, "sandbox") && cloudCredentialSupported(id);
  });
  return Response.json({ ok: true, harnesses });
});
