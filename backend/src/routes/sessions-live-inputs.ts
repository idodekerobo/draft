import { trace } from "draft-core/latency-trace";
import { enqueueSessionMessage, type QueuedSessionMessage } from "../metaharness/sessions/features/inputs/enqueue";
import { VIEWER_INPUT_LIMIT, viewerMessageInputs } from "../metaharness/sessions/viewer-inputs";
import { notifyWatches } from "../metaharness/sessions/production";
import { withHostAuth } from "../auth/with-host-auth";
import { withAuth } from "../auth/withAuth";
import { serviceClient } from "../db/client";
import { recordError } from "../errors/record-error";
import { productionStartDeps } from "../metaharness/sessions/cloud/deps";
import { beginCloudSessionWake } from "../metaharness/sessions/cloud/wake";
import { reviveAndWake } from "./sessions-live-resume";
import { interactiveAdapterFor } from "draft-core/harnesses";
import { MAX_ATTACHMENTS_PER_MESSAGE, validateSessionMessage, deliveredText, splitAuthor, type AttachmentInfo } from "draft-core/live-sessions";
import { sameText } from "draft-core/harnesses/claude/live-input-text";
import { attachmentInfo, loadAttachmentsByInput, pendingAttachment, releaseAttachments, restoreAttachments } from "../metaharness/sessions/features/attachments/load";
import type { SessionAttachmentRow, SessionEventRow, SessionInputRow, SessionInputState } from "../types/tables";
import { authorize, authorizeHostMember, denyForeignHome, authorizeHostSession, errorResponse, hostIdFor, knownDbError, optionalString, readBody } from "./sessions-live-shared";

type InputsRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/inputs">;
type PendingRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/inputs/pending">;
type InputRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/inputs/:inputId">;
type InputStateRequest = Bun.BunRequest<"/workspaces/:id/live-sessions/:sessionId/inputs/:inputId/state">;

const INPUT_COLUMNS = "id, author_user_id, author_name, kind, payload, state, reason, consumed_seq, revision, created_at, updated_at";
const VIEWER_LIMIT = VIEWER_INPUT_LIMIT;
const REASON_MAX_CHARS = 100;
const HOST_TARGET_STATES = new Set<SessionInputState>(["queued", "delivering", "failed", "uncertain", "consumed"]);
const HOST_SOURCE_STATES = new Set<SessionInputState>(["queued", "delivering"]);

type PublicInput = {
  id: string;
  author_user_id: string;
  author_name: string;
  kind: SessionInputRow["kind"];
  text: string;
  attachments: AttachmentInfo[];
  state: SessionInputState;
  reason: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

const textOf = (row: Pick<SessionInputRow, "payload">) => (typeof row.payload.text === "string" ? row.payload.text : "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function publicInput(row: SessionInputRow, files: SessionAttachmentRow[] = []): PublicInput {
  return {
    id: row.id,
    author_user_id: row.author_user_id,
    author_name: row.author_name,
    kind: row.kind,
    text: textOf(row),
    attachments: files.map(attachmentInfo),
    state: row.state,
    reason: row.reason,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** The ids a request names, or null when it names something that is not a list of ids. */
function parseAttachmentIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && UUID.test(id))) return null;
  return value as string[];
}

/** Whether the session's harness can take files. */
async function sessionTakesAttachments(workspaceId: string, sessionId: string): Promise<boolean> {
  const { data } = await serviceClient.from("sessions").select("harness").eq("id", sessionId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle<{ harness: string | null }>();
  return interactiveAdapterFor(data?.harness ?? "claude")?.capabilities.attachments.images === true;
}

/**
 * A message sent to a sleeping cloud session wakes it. The message is stored first, so a failed wake never fails
 * the send: the message waits for the next wake. Only the claim is awaited.
 */
async function wakeIfSleeping(workspaceId: string, sessionId: string, input: QueuedSessionMessage): Promise<"claimed" | "not_claimed" | "failed"> {
  if (input.execution_target !== "sandbox" || input.session_status !== "sleeping" || !["queued", "delivering"].includes(input.state)) return "not_claimed";
  try {
    const begun = await beginCloudSessionWake({ workspaceId, sessionId }, productionStartDeps());
    if (begun.status === "claimed") void begun.launch.catch((error) => recordError({ workspaceId, sessionId, operation: "session", code: "wake_failed", message: "Waking a sleeping cloud session failed", error }));
    return begun.status;
  } catch (error) {
    await recordError({ workspaceId, sessionId, operation: "session", code: "wake_failed", message: "Waking a sleeping cloud session failed", error });
  }
  return "failed";
}

async function createInput(workspaceId: string, sessionId: string, userId: string, text: string, clientInputId?: string, attachmentIds: string[] = []): Promise<Response> {
  let stored: QueuedSessionMessage;
  try { stored = await enqueueSessionMessage(serviceClient, workspaceId, sessionId, userId, text, clientInputId, attachmentIds); }
  catch (error) {
    const code = error instanceof Error ? error.message : "input_create_failed";
    return knownDbError(code) ?? errorResponse("input_create_failed", 500, error, workspaceId, sessionId);
  }
  trace("input_committed", { sessionId, inputId: stored.id });
  const wake = await wakeIfSleeping(workspaceId, sessionId, stored);
  let files: SessionAttachmentRow[] = [];
  try {
    files = (await loadAttachmentsByInput(workspaceId, sessionId, attachmentIds.length > 0 ? [stored.id] : [])).get(stored.id) ?? [];
  } catch (failure) {
    // The message is already stored, so a failed read of its files only leaves them out of this response.
    await recordError({ workspaceId, sessionId, operation: "session", code: "attachment_lookup_failed", message: "Reading a new message's files failed", error: failure });
  }
  return Response.json({ ok: true, input: publicInput(stored, files), wake }, { status: 201 });
}

export type ViewerInputs = { ok: true; inputs: Array<ReturnType<typeof publicInput> & { mine: boolean }> } | { ok: false; error: unknown };

/** The caller's messages that Claude has not yet taken, plus those of teammates. */
export async function loadViewerInputs(workspaceId: string, sessionId: string, userId: string): Promise<ViewerInputs> {
  const { data, error } = await viewerMessageInputs(serviceClient, workspaceId, sessionId, ["queued", "delivering", "failed", "uncertain"], INPUT_COLUMNS);
  if (error) return { ok: false, error };
  const rows = (data ?? []) as unknown as SessionInputRow[];
  try {
    const files = await loadAttachmentsByInput(workspaceId, sessionId, rows.map((row) => row.id));
    // A message Draft wrote for the session (a lead's task, a team update) is stored under the owner but is not theirs.
    return { ok: true, inputs: rows.map((row) => ({ ...publicInput(row, files.get(row.id)), mine: row.author_user_id === userId && !row.payload.source })) };
  } catch (failure) {
    return { ok: false, error: failure };
  }
}

export const INPUTS_LIST = withAuth<InputsRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const foreignHome = await denyForeignHome(workspaceId, sessionId, caller.userId);
  if (foreignHome) return foreignHome;

  const loaded = await loadViewerInputs(workspaceId, sessionId, caller.userId);
  if (!loaded.ok) return errorResponse("inputs_lookup_failed", 500, loaded.error, workspaceId, sessionId);
  return Response.json({ inputs: loaded.inputs });
});

export const INPUTS_CREATE = withAuth<InputsRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const foreignHome = await denyForeignHome(workspaceId, sessionId, caller.userId);
  if (foreignHome) return foreignHome;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;

  const attachmentIds = parseAttachmentIds(parsed.body.attachmentIds);
  if (!attachmentIds) return errorResponse("invalid_body", 400);
  if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) return errorResponse("too_many_attachments", 400);
  const checked = validateSessionMessage(parsed.body.text, undefined, attachmentIds.length > 0);
  if (!checked.ok) return errorResponse(checked.error, 400);
  const inputId = parsed.body.clientInputId;
  if (inputId !== undefined && (typeof inputId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(inputId))) return errorResponse("invalid_input_id", 400);
  if (attachmentIds.length > 0 && !(await sessionTakesAttachments(workspaceId, sessionId))) return errorResponse("attachments_unsupported", 400);
  return createInput(workspaceId, sessionId, caller.userId, checked.text, inputId as string | undefined, attachmentIds);
});

/** Asks the host to put a waiting message into the turn that is running, instead of after it. */
async function steerInput(workspaceId: string, sessionId: string, inputId: string, userId: string): Promise<Response> {
  const { data: session } = await serviceClient.from("sessions").select("harness").eq("id", sessionId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle<{ harness: string }>();
  if (!session) return errorResponse("session_not_found", 404);
  if (!interactiveAdapterFor(session.harness)?.capabilities.steer) return errorResponse("steer_not_supported", 409);

  const { data, error } = await serviceClient
    .from("session_inputs")
    .select(INPUT_COLUMNS)
    .eq("id", inputId)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("author_user_id", userId)
    .eq("kind", "message")
    .eq("state", "queued")
    .is("dismissed_at", null)
    .maybeSingle<SessionInputRow>();
  if (error) return errorResponse("input_update_failed", 500, error, workspaceId, sessionId);
  if (!data) return errorResponse("input_not_actionable", 409);

  const { error: updateError } = await serviceClient
    .from("session_inputs")
    .update({ payload: { ...data.payload, steer: true } })
    .eq("id", inputId)
    .eq("state", "queued");
  if (updateError) return errorResponse("input_update_failed", 500, updateError, workspaceId, sessionId);
  return Response.json({ ok: true });
}

/** Withdraws the author's own message before the host takes it. The host may claim it first, and then it is sent. */
async function cancelInput(workspaceId: string, sessionId: string, inputId: string, userId: string): Promise<Response> {
  const { data, error } = await serviceClient
    .from("session_inputs")
    .select("id")
    .eq("id", inputId)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("author_user_id", userId)
    .eq("kind", "message")
    .eq("state", "queued")
    .is("dismissed_at", null)
    .maybeSingle<{ id: string }>();
  if (error) return errorResponse("input_update_failed", 500, error, workspaceId, sessionId);
  if (!data) return errorResponse("input_not_actionable", 409);

  const { data: changed, error: transitionError } = await serviceClient.rpc("transition_session_input", {
    p_input_id: inputId,
    p_session_id: sessionId,
    p_from: ["queued"],
    p_to: "cancelled",
    p_reason: null,
    p_consumed_seq: null,
  });
  if (transitionError) return errorResponse("input_update_failed", 500, transitionError, workspaceId, sessionId);
  return changed === true ? Response.json({ ok: true }) : errorResponse("input_not_actionable", 409);
}

/**
 * Resend to an ended cloud session revives it first, when the caller owns it, so the new message wakes it on its kept disk.
 * A teammate is told to ask the owner. Answers a Response only when the resend must stop.
 */
async function reviveForResend(workspaceId: string, sessionId: string, userId: string): Promise<Response | null> {
  const { data, error } = await serviceClient
    .from("sessions")
    .select("owner_user_id, execution_target, status")
    .eq("id", sessionId)
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null)
    .maybeSingle<{ owner_user_id: string; execution_target: string; status: string }>();
  if (error) return errorResponse("session_lookup_failed", 500, error, workspaceId, sessionId);
  if (!data || data.execution_target !== "sandbox" || data.status !== "ended") return null;
  if (data.owner_user_id !== userId) return errorResponse("owner_must_resume", 409);
  const revived = await reviveAndWake(workspaceId, sessionId, userId, false);
  return revived instanceof Response ? revived : null;
}

export const INPUT_ACTION = withAuth<InputRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId, inputId } = req.params;
  const denied = await authorize(workspaceId, caller.userId);
  if (denied) return denied;
  const foreignHome = await denyForeignHome(workspaceId, sessionId, caller.userId);
  if (foreignHome) return foreignHome;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const action = parsed.body.action;
  if (action !== "resend" && action !== "dismiss" && action !== "steer" && action !== "cancel") return errorResponse("invalid_action", 400);
  if (action === "cancel") return cancelInput(workspaceId, sessionId, inputId, caller.userId);
  if (action === "steer") return steerInput(workspaceId, sessionId, inputId, caller.userId);
  if (action === "resend") {
    // Checked before the revive, so a bad input id cannot wake or restore a session.
    const { data: resendable, error: inputError } = await serviceClient
      .from("session_inputs")
      .select("id")
      .eq("id", inputId)
      .eq("session_id", sessionId)
      .eq("workspace_id", workspaceId)
      .eq("author_user_id", caller.userId)
      .eq("kind", "message")
      .in("state", ["failed", "uncertain"])
      .is("dismissed_at", null)
      .maybeSingle();
    if (inputError) return errorResponse("input_update_failed", 500, inputError, workspaceId, sessionId);
    if (!resendable) return errorResponse("input_not_actionable", 409);
    const revived = await reviveForResend(workspaceId, sessionId, caller.userId);
    if (revived) return revived;
  }

  const { data: dismissed, error } = await serviceClient
    .from("session_inputs")
    .update({ dismissed_at: new Date().toISOString() })
    .eq("id", inputId)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("author_user_id", caller.userId)
    .eq("kind", "message")
    .in("state", ["failed", "uncertain"])
    .is("dismissed_at", null)
    .select(INPUT_COLUMNS);
  if (error) return errorResponse("input_update_failed", 500, error, workspaceId, sessionId);
  const old = ((dismissed ?? []) as SessionInputRow[])[0];
  if (!old) return errorResponse("input_not_actionable", 409);
  if (action === "dismiss") return Response.json({ ok: true });

  let released: string[];
  try {
    released = await releaseAttachments(old.id);
  } catch (failure) {
    await serviceClient.from("session_inputs").update({ dismissed_at: null }).eq("id", inputId);
    return errorResponse("input_update_failed", 500, failure, workspaceId, sessionId);
  }
  const created = await createInput(workspaceId, sessionId, caller.userId, textOf(old), undefined, released);
  if (!created.ok) {
    await serviceClient.from("session_inputs").update({ dismissed_at: null }).eq("id", inputId);
    await restoreAttachments(old.id, released);
  }
  return created;
});

export const INPUTS_PENDING = withHostAuth<PendingRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId } = req.params;
  const params = new URL(req.url).searchParams;
  let query = serviceClient
    .from("session_inputs")
    .select(INPUT_COLUMNS)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .in("state", ["queued", "delivering"])
    .order("created_at", { ascending: true })
    .limit(VIEWER_LIMIT);
  if (params.get("kinds") !== "all") query = query.eq("kind", "message");

  // The read runs beside the access check, and its rows are used only after that check passes.
  const [owned, { data, error }] = await Promise.all([authorizeHostSession(workspaceId, sessionId, caller), query]);
  if (!owned.ok) return owned.response;
  const target = hostIdFor(caller, params.get("hostId"));
  if (!target.ok) return target.response;
  if (target.hostId !== owned.session.host_id) return errorResponse("foreign_host", 403);
  if (error) return errorResponse("inputs_lookup_failed", 500, error, workspaceId, sessionId);

  const rows = (data ?? []) as SessionInputRow[];
  let inputs;
  try {
    const files = await loadAttachmentsByInput(workspaceId, sessionId, rows.filter((row) => row.kind === "message").map((row) => row.id));
    inputs = await Promise.all(
      rows.map(async (row) => ({
        ...publicInput(row),
        payload: row.payload,
        ...(row.kind === "message"
          ? { delivered_text: deliveredText(row.author_name, textOf(row), row.id), attachments: await Promise.all((files.get(row.id) ?? []).map(pendingAttachment)) }
          : {}),
      })),
    );
  } catch (failure) {
    return errorResponse("inputs_lookup_failed", 500, failure, workspaceId, sessionId);
  }
  return Response.json({ inputs });
});

const HOST_TRANSITION_ERRORS: Record<string, number> = { not_session_owner: 403, invalid_state: 400, invalid_transition: 409 };

export const INPUT_STATE = withHostAuth<InputStateRequest>(async (req, caller) => {
  const { id: workspaceId, sessionId, inputId } = req.params;
  const member = await authorizeHostMember(workspaceId, caller);
  if (!member.ok) return member.response;

  const parsed = await readBody(req);
  if (!parsed.ok) return parsed.response;
  const { body } = parsed;
  const target = hostIdFor(caller, optionalString(body.hostId, 200));
  if (!target.ok) return target.response;

  const to = body.to as SessionInputState;
  const from = body.from;
  if (!HOST_TARGET_STATES.has(to)) return errorResponse("invalid_state", 400);
  if (!Array.isArray(from) || from.length === 0 || !from.every((s) => HOST_SOURCE_STATES.has(s))) {
    return errorResponse("invalid_state", 400);
  }

  const { data, error } = await serviceClient.rpc("host_transition_session_input", {
    p_input_id: inputId,
    p_session_id: sessionId,
    p_workspace_id: workspaceId,
    p_owner_user_id: member.ownerUserId,
    p_host_id: target.hostId,
    p_from: from,
    p_to: to,
    p_reason: optionalString(body.reason, REASON_MAX_CHARS),
  });
  if (error) {
    const known = Object.keys(HOST_TRANSITION_ERRORS).find((code) => error.message.includes(code));
    if (known) return errorResponse(known, HOST_TRANSITION_ERRORS[known]);
    return knownDbError(error.message) ?? errorResponse("input_update_failed", 500, error, workspaceId, sessionId);
  }
  if (data === true && (to === "failed" || to === "cancelled")) notifyWatches(workspaceId, sessionId);
  return Response.json({ ok: true, changed: data === true });
});

const TAG_REF = /^\[[^\]\n]{1,60} via Draft #([0-9a-f]{8})\]/gm;
const tagRefs = (text: string): string[] => [...text.matchAll(TAG_REF)].map((m) => m[1]!);

/** Marks a delivering (or uncertain) input consumed when the transcript shows its message as a new user turn. */
export async function matchConsumedInputs(workspaceId: string, sessionId: string, afterSeq: number, uptoSeq: number): Promise<void> {
  if (uptoSeq <= afterSeq) return;
  try {
    const { data: waiting, error: waitingError } = await serviceClient
      .from("session_inputs")
      .select("id, author_name, payload, state, created_at")
      .eq("session_id", sessionId)
      .eq("workspace_id", workspaceId)
      .eq("kind", "message")
      .in("state", ["delivering", "uncertain"])
      .is("dismissed_at", null)
      .order("created_at", { ascending: true });
    if (waitingError) throw waitingError;
    if (!waiting || waiting.length === 0) return;

    const { data: events, error } = await serviceClient
      .from("session_events")
      .select("seq, payload")
      .eq("session_id", sessionId)
      .eq("workspace_id", workspaceId)
      .eq("kind", "user_message")
      .gt("seq", afterSeq)
      .lte("seq", uptoSeq)
      .order("seq", { ascending: true });
    if (error) throw error;
    const turns = ((events ?? []) as Pick<SessionEventRow, "seq" | "payload">[]).filter((e) => !e.payload.agent_id && typeof e.payload.text === "string");
    if (turns.length === 0) return;

    const candidates = [...(waiting as Pick<SessionInputRow, "id" | "author_name" | "payload" | "state">[])];
    const consume = async (match: (typeof candidates)[number], seq: number) => {
      candidates.splice(candidates.indexOf(match), 1);
      const { error: moveError } = await serviceClient.rpc("transition_session_input", {
        p_input_id: match.id,
        p_session_id: sessionId,
        p_from: ["delivering", "uncertain"],
        p_to: "consumed",
        p_reason: null,
        p_consumed_seq: seq,
      });
      if (moveError) throw moveError;
    };
    for (const turn of turns) {
      const turnText = turn.payload.text as string;
      const { inputRef } = splitAuthor(turnText);
      // Messages sent before the tag carried an id have none, and fall back to the text.
      const sameBody = (c: (typeof candidates)[number]) =>
        sameText(deliveredText(c.author_name, textOf(c), c.id), turnText) || sameText(deliveredText(c.author_name, textOf(c)), turnText);
      const byRef = inputRef ? candidates.filter((c) => c.id.startsWith(inputRef)) : [];
      const match = byRef.length === 1 ? byRef[0] : (byRef.length > 1 ? byRef : candidates).find(sameBody);
      if (match) await consume(match, turn.seq);

      // A merged turn can carry several sent messages, each with its own tag.
      for (const ref of tagRefs(turnText)) {
        const hits = candidates.filter((c) => c.id.startsWith(ref));
        if (hits.length === 1) await consume(hits[0]!, turn.seq);
      }
    }
  } catch (error) {
    void recordError({
      workspaceId,
      sessionId,
      operation: "session",
      message: "Could not match a user turn to a sent message",
      code: "input_match_failed",
      detail: { error: error instanceof Error ? error.message : String(error) },
    });
  }
}

/**
 * Settles the messages an ended session left unfinished. A queued one was never pasted, so it failed. A delivering one
 * may have reached the agent, so it is uncertain. Queued goes first, to catch one the host claims between the updates.
 */
export async function settleUnfinishedInputs(sessionId: string, reason: "session_ended" | "session_cleared" = "session_ended"): Promise<void> {
  for (const [from, to] of [["queued", "failed"], ["delivering", "uncertain"]] as const) {
    await serviceClient
      .from("session_inputs")
      .update({ state: to, reason, updated_at: new Date().toISOString() })
      .eq("session_id", sessionId)
      .eq("state", from);
  }
}
