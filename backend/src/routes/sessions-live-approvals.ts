import { trace } from "draft-core/latency-trace";
import { notifyWaiting, notifyWatches } from "../metaharness/sessions/production";
import { harnessModes, isEffortFor, isKnownModel } from "draft-core/harnesses";
import { MAX_DECISION_MESSAGE_CHARS } from "draft-core/live-sessions";
import { withHostAuth } from "../auth/with-host-auth";
import { withAuth } from "../auth/withAuth";
import { serviceClient } from "../db/client";
import { isHomeModel } from "../draft-agent/models";
import { CLOUD_BLOCKED_APPROVAL } from "../metaharness/sessions/cloud/parse-start";
import type { SessionInputRow } from "../types/tables";
import { authorName, authorize, authorizeHostSession, denyForeignHome, errorResponse, hostIdFor, knownDbError, optionalString, readBody } from "./sessions-live-shared";

type DecisionRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/approvals/:requestId/decision">;
type StopRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/stop">;
type ModeRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/mode">;
type HostEventsRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/host-events">;

const MAX_HOST_EVENTS = 20;
const HOST_EVENT_KINDS = new Set(["permission_request", "permission_resolved", "session_note", "assistant_text", "turn_settled"]);
const TURN_OUTCOMES = new Set(["completed", "interrupted", "failed"]);
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;

const MAX_ANSWERS = 20;
const MAX_ANSWER_KEY_CHARS = 4000;
const MAX_ANSWER_CHARS = 2000;
const MAX_ANSWER_LIST = 50;

type Extras = { answers: Record<string, string | string[]> | null; message: string | null; scope: "once" | "session" | null; permissionMode: "auto" | "default" | null };

const isShortString = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_ANSWER_CHARS;

/** The optional parts of a decision: answers to a question, a reason, and how long an allow lasts. */
function parseExtras(body: Record<string, unknown>): { ok: true; extras: Extras } | { ok: false; error: string } {
  let answers: Extras["answers"] = null;
  if (body.answers !== undefined && body.answers !== null) {
    const raw = body.answers;
    if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "invalid_answers" };
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > MAX_ANSWERS) return { ok: false, error: "invalid_answers" };
    answers = {};
    for (const [key, value] of entries) {
      if (!key || key.length > MAX_ANSWER_KEY_CHARS) return { ok: false, error: "invalid_answers" };
      if (isShortString(value)) answers[key] = value;
      else if (Array.isArray(value) && value.length <= MAX_ANSWER_LIST && value.every(isShortString)) answers[key] = value;
      else return { ok: false, error: "invalid_answers" };
    }
  }

  let message: string | null = null;
  if (body.message !== undefined && body.message !== null) {
    if (typeof body.message !== "string") return { ok: false, error: "invalid_message" };
    if (body.message.length > MAX_DECISION_MESSAGE_CHARS) return { ok: false, error: "message_too_long" };
    message = body.message.trim() || null;
  }

  let scope: Extras["scope"] = null;
  if (body.scope !== undefined && body.scope !== null) {
    if (body.scope !== "once" && body.scope !== "session") return { ok: false, error: "invalid_scope" };
    scope = body.scope;
  }
  let permissionMode: Extras["permissionMode"] = null;
  if (body.permissionMode !== undefined && body.permissionMode !== null) {
    if (body.permissionMode !== "auto" && body.permissionMode !== "default") return { ok: false, error: "invalid_permission_mode" };
    permissionMode = body.permissionMode;
  }
  return { ok: true, extras: { answers, message, scope, permissionMode } };
}

/** Any member can decide an open permission request on a team session. A Home session is its owner's alone. The first decision wins. */
export const DECISION = withAuth<DecisionRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId, requestId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const foreignHome = await denyForeignHome(workspaceId, sessionId, caller.userId);
  if (foreignHome) return foreignHome;
  if (!REQUEST_ID.test(requestId)) return errorResponse("invalid_request_id", 400);
  const name = authorName(caller.userId);

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const decision = parsed.body.decision;
  if (decision !== "allow" && decision !== "deny") return errorResponse("invalid_decision", 400);
  const extras = parseExtras(parsed.body);
  if (!extras.ok) return errorResponse(extras.error, 400);

  const { data, error } = await serviceClient.rpc("create_permission_decision", {
    p_session_id: sessionId,
    p_workspace_id: workspaceId,
    p_author_user_id: caller.userId,
    p_author_name: await name,
    p_request_id: requestId,
    p_decision: decision,
    p_answers: extras.extras.answers,
    p_message: extras.extras.message,
    p_scope: extras.extras.scope,
    p_permission_mode: extras.extras.permissionMode,
  });
  if (error) return knownDbError(error.message) ?? errorResponse("decision_failed", 500, error, workspaceId, sessionId);

  const result = data as { outcome: string; by_name?: string; decision?: string; reason?: string };
  if (result.outcome === "created") return Response.json({ ok: true }, { status: 201 });
  if (result.outcome === "already_decided") {
    return Response.json({ ok: false, error: "already_decided", by_name: result.by_name ?? null, decision: result.decision ?? null }, { status: 409 });
  }
  return Response.json({ ok: false, error: "request_closed", reason: result.reason ?? null }, { status: 409 });
});

/** The caller's own messages that Claude has not taken yet. Stop pulls them back so the sender can edit them. */
async function withdrawQueuedMessages(workspaceId: string, sessionId: string, userId: string): Promise<{ id: string; text: string }[]> {
  const { data, error } = await serviceClient
    .from("session_inputs")
    .select("id, payload")
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("author_user_id", userId)
    .eq("kind", "message")
    .eq("state", "queued")
    .is("dismissed_at", null)
    .order("created_at", { ascending: true });
  if (error) throw error;

  const withdrawn: { id: string; text: string }[] = [];
  for (const row of (data ?? []) as Pick<SessionInputRow, "id" | "payload">[]) {
    const { data: changed, error: transitionError } = await serviceClient.rpc("transition_session_input", {
      p_input_id: row.id,
      p_session_id: sessionId,
      p_from: ["queued"],
      p_to: "cancelled",
      p_reason: null,
      p_consumed_seq: null,
    });
    if (transitionError) throw transitionError;
    if (changed === true) withdrawn.push({ id: row.id, text: typeof row.payload.text === "string" ? row.payload.text : "" });
  }
  return withdrawn;
}

/** A sleeping cloud session has no run to stop, and a run to switch the mode of. The next message wakes it. */
async function refuseIfSleeping(workspaceId: string, sessionId: string): Promise<Response | null> {
  const { data, error } = await serviceClient
    .from("sessions")
    .select("execution_target, status")
    .eq("id", sessionId)
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null)
    .maybeSingle<{ execution_target: string; status: string }>();
  if (error) return errorResponse("session_lookup_failed", 500, error, workspaceId, sessionId);
  return data?.execution_target === "sandbox" && data.status === "sleeping" ? errorResponse("session_sleeping", 409) : null;
}

/**
 * Any member can ask the host to interrupt the running turn. A second Stop while one waits does nothing.
 * The caller's own queued messages are withdrawn and returned; the host may claim one first, and then it is sent.
 */
export const STOP = withAuth<StopRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const foreignHome = await denyForeignHome(workspaceId, sessionId, caller.userId);
  if (foreignHome) return foreignHome;
  const sleeping = await refuseIfSleeping(workspaceId, sessionId);
  if (sleeping) return sleeping;

  // Dismissing a prompt keeps the caller's queued messages, so they go through once it is gone.
  const parsed = await readBody(req);
  const keepQueued = parsed.ok && parsed.body.keepQueued === true;
  const name = authorName(caller.userId);

  let withdrawn: { id: string; text: string }[];
  let waitingResult;
  try {
    [withdrawn, waitingResult] = await Promise.all([
      keepQueued ? Promise.resolve([]) : withdrawQueuedMessages(workspaceId, sessionId, caller.userId),
      serviceClient.from("session_inputs").select("id").eq("session_id", sessionId).eq("workspace_id", workspaceId).eq("kind", "stop").in("state", ["queued", "delivering"]),
    ]);
  } catch (error) {
    return errorResponse("stop_failed", 500, error, workspaceId, sessionId);
  }
  const { data: waiting, error: waitingError } = waitingResult;
  if (waitingError) return errorResponse("stop_failed", 500, waitingError, workspaceId, sessionId);
  const existingStop = ((waiting ?? []) as Pick<SessionInputRow, "id">[])[0];
  if (existingStop) return Response.json({ ok: true, already_requested: true, stopId: existingStop.id, withdrawn });

  const { data: stop, error } = await serviceClient.rpc("create_session_input", {
    p_session_id: sessionId,
    p_workspace_id: workspaceId,
    p_author_user_id: caller.userId,
    p_author_name: await name,
    p_kind: "stop",
    p_payload: {},
  });
  if (error) return knownDbError(error.message) ?? errorResponse("stop_failed", 500, error, workspaceId, sessionId);
  if (!stop?.id) return errorResponse("stop_failed", 500, "Missing stop input ID", workspaceId, sessionId);
  trace("input_committed", { sessionId, inputId: stop.id }, { kind: "stop" });
  return Response.json({ ok: true, stopId: stop.id, withdrawn }, { status: 201 });
});

/** Any member can ask the host to switch the session's mode. The host applies it, and reports the mode it reached. */
export const MODE = withAuth<ModeRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const foreignHome = await denyForeignHome(workspaceId, sessionId, caller.userId);
  if (foreignHome) return foreignHome;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const name = authorName(caller.userId);
  const { permissionMode, approvalMode, model, reasoningEffort } = parsed.body;
  if (permissionMode === undefined && approvalMode === undefined && model === undefined && reasoningEffort === undefined) return errorResponse("invalid_mode", 400);

  const { data: session, error: lookupError } = await serviceClient
    .from("sessions")
    .select("harness, status, session_type, owner_user_id, model, reasoning_effort, execution_target")
    .eq("id", sessionId)
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null)
    .maybeSingle<{ harness: string; status: string; session_type: string; owner_user_id: string; model: string | null; reasoning_effort: string | null; execution_target: string }>();
  if (lookupError) return errorResponse("mode_failed", 500, lookupError, workspaceId, sessionId);
  if (!session) return errorResponse("session_not_found", 404);
  if (session.session_type === "routine") return errorResponse("routine_read_only", 409);
  if (session.status === "ended") return errorResponse("session_ended", 409);

  // Home runs in the backend on pi, whose models are not a harness's. It takes a model change and nothing else.
  if (session.execution_target === "backend") {
    if (permissionMode !== undefined || approvalMode !== undefined || reasoningEffort !== undefined) return errorResponse("invalid_mode", 400);
    if (session.owner_user_id !== caller.userId) return errorResponse("not_owner", 403);
    if (typeof model !== "string" || !isHomeModel(model)) return errorResponse("unknown_model", 400);
    const { error: homeError } = await serviceClient.rpc("create_session_input", {
      p_session_id: sessionId, p_workspace_id: workspaceId, p_author_user_id: caller.userId, p_author_name: await name, p_kind: "set_mode", p_payload: { model },
    });
    if (homeError) return knownDbError(homeError.message) ?? errorResponse("mode_failed", 500, homeError, workspaceId, sessionId);
    return Response.json({ ok: true }, { status: 201 });
  }

  const modes = harnessModes(session.harness, model === undefined ? session.model : typeof model === "string" ? model : null);
  const payload: Record<string, string | null> = {};
  if (model !== undefined || reasoningEffort !== undefined) {
    if (model !== undefined && model !== null && (typeof model !== "string" || !isKnownModel(session.harness, model))) return errorResponse("unknown_model", 400);
    if (reasoningEffort !== undefined && reasoningEffort !== null && typeof reasoningEffort !== "string") return errorResponse("unknown_reasoning_effort", 400);
    const nextModel = model !== undefined ? model : session.model;
    // A new model with no effort sent drops the old effort, since the new model may not accept it.
    const nextEffort = reasoningEffort !== undefined ? reasoningEffort : model !== undefined && isEffortFor(session.harness, nextModel, session.reasoning_effort) ? session.reasoning_effort : null;
    if (!isEffortFor(session.harness, nextModel, nextEffort)) return errorResponse("unknown_reasoning_effort", 400);
    payload.model = nextModel;
    payload.reasoningEffort = nextEffort;
  }
  for (const [field, asked, options] of [["permissionMode", permissionMode, modes.permission], ["approvalMode", approvalMode, modes.approval]] as const) {
    if (asked === undefined) continue;
    if (typeof asked !== "string" || !options.some((m) => m.value === asked)) return errorResponse("invalid_mode", 400);
    if (field === "approvalMode" && asked === CLOUD_BLOCKED_APPROVAL && session.execution_target === "sandbox") return errorResponse("invalid_mode", 400);
    payload[field] = asked;
  }

  if (session.execution_target === "sandbox" && session.status === "sleeping") {
    if (permissionMode !== undefined || approvalMode !== undefined) return errorResponse("session_sleeping", 409);
    const { data: updated, error } = await serviceClient
      .from("sessions")
      .update({ model: payload.model, reasoning_effort: payload.reasoningEffort })
      .eq("id", sessionId)
      .eq("workspace_id", workspaceId)
      .eq("status", "sleeping")
      .is("deleted_at", null)
      .select("id")
      .maybeSingle();
    if (error) return errorResponse("mode_failed", 500, error, workspaceId, sessionId);
    if (!updated) return errorResponse("session_changed", 409);
    return Response.json({ ok: true }, { status: 201 });
  }

  const { error } = await serviceClient.rpc("create_session_input", {
    p_session_id: sessionId,
    p_workspace_id: workspaceId,
    p_author_user_id: caller.userId,
    p_author_name: await name,
    p_kind: "set_mode",
    p_payload: payload,
  });
  if (error) return knownDbError(error.message) ?? errorResponse("mode_failed", 500, error, workspaceId, sessionId);
  return Response.json({ ok: true }, { status: 201 });
});

type HostEvent = { sourceId: string; kind: string; payload: Record<string, unknown> };

function isTurnSettledPayload(payload: object): boolean {
  const { turnKey, outcome } = payload as { turnKey?: unknown; outcome?: unknown };
  return typeof turnKey === "string" && turnKey.length > 0 && turnKey.length <= 200 && typeof outcome === "string" && TURN_OUTCOMES.has(outcome);
}

function isHostEvent(value: unknown): value is HostEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.sourceId === "string" &&
    event.sourceId.length > 0 &&
    event.sourceId.length <= 200 &&
    typeof event.kind === "string" &&
    HOST_EVENT_KINDS.has(event.kind) &&
    !!event.payload &&
    typeof event.payload === "object" &&
    !Array.isArray(event.payload) &&
    (event.kind !== "turn_settled" || isTurnSettledPayload(event.payload))
  );
}

/** The host reports what only it can see: a permission request, how one ended, a note such as a Stop. */
export const HOST_EVENTS = withHostAuth<HostEventsRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const owned = await authorizeHostSession(workspaceId, sessionId, caller);
  if (!owned.ok) return owned.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const target = hostIdFor(caller, optionalString(parsed.body.hostId, 200));
  if (!target.ok) return target.response;
  const hostId = target.hostId;
  if (!hostId) return errorResponse("missing_host_id", 400);
  const events = parsed.body.events;
  if (!Array.isArray(events) || events.length === 0 || events.length > MAX_HOST_EVENTS || !events.every(isHostEvent)) {
    return errorResponse("invalid_events", 400);
  }

  const { data, error } = await serviceClient.rpc("append_session_events", {
    p_session_id: sessionId,
    p_workspace_id: workspaceId,
    p_host_id: hostId,
    // The host sets only the turn's key and outcome. The backend fills in the inputs it answered.
    p_events: (events as HostEvent[]).map((e) => ({ source_id: e.sourceId, kind: e.kind, payload: e.kind === "turn_settled" ? { turnKey: e.payload.turnKey, outcome: e.payload.outcome } : e.payload })),
  });
  if (error) return knownDbError(error.message) ?? errorResponse("append_failed", 500, error, workspaceId, sessionId);
  const appended = data as { last_seq: number; inserted: number };
  if (appended.inserted > 0 && (events as HostEvent[]).some((e) => e.kind === "turn_settled")) notifyWatches(workspaceId, sessionId);
  if (appended.inserted > 0 && (events as HostEvent[]).some((e) => e.kind === "permission_request")) notifyWaiting(workspaceId, sessionId);
  return Response.json({ ok: true, ...appended });
});
