import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../errors/record-error";
import { loadSession } from "./access";
import { sessionUrl } from "./links";
import { truncationNote } from "./reply";
import { peerLabel } from "./team";
import { wakeSession } from "./wake";
import type { ControlDeps } from "./types";

const REPLY_CHARS = 4_000;
const SWEEP_PAGE = 100;
const SWEEP_MAX_PAGES = 50;

interface WatchRow {
  id: string;
  workspace_id: string;
  watcher_session_id: string;
  target_session_id: string;
  target_input_id: string;
}

type Settled = { status: "completed" | "interrupted" | "failed" | "ended" | "failed to start" | "uncertain" | "unknown"; replyFromSeq: number | null };

/** A message Draft is unsure reached the session may still be confirmed from the transcript, so it is given this long first. */
const UNCERTAIN_GRACE_MS = 60_000;
/** A session that went to sleep may still have a turn to report from before, so it is given this long before the outcome is called unknown. */
const UNKNOWN_GRACE_MS = 2 * 60_000;

async function activeWatches(client: SupabaseClient, targetSessionId: string): Promise<WatchRow[]> {
  const { data, error } = await client
    .from("session_watches")
    .select("id, workspace_id, watcher_session_id, target_session_id, target_input_id")
    .eq("target_session_id", targetSessionId)
    .eq("status", "active");
  if (error) throw error;
  return (data ?? []) as WatchRow[];
}

/** The way a watched message's reply ended, or null while it is still going. */
async function settledFor(client: SupabaseClient, watch: WatchRow): Promise<Settled | null> {
  const [input, settledEvent, target] = await Promise.all([
    client.from("session_inputs").select("state, consumed_seq, updated_at").eq("id", watch.target_input_id).maybeSingle(),
    client.from("session_events").select("seq, payload").eq("session_id", watch.target_session_id).eq("kind", "turn_settled").contains("payload", { inputIds: [watch.target_input_id] }).order("seq", { ascending: true }).limit(1).maybeSingle(),
    client.from("sessions").select("status, end_reason, last_seen").eq("id", watch.target_session_id).maybeSingle(),
  ]);
  for (const result of [input, settledEvent, target]) if (result.error) throw result.error;
  const inputRow = input.data as { state: string; consumed_seq: number | null; updated_at?: string } | null;
  const event = settledEvent.data as { seq: number; payload: { outcome?: "completed" | "interrupted" | "failed" } } | null;
  const session = target.data as { status: string; end_reason: string | null; last_seen?: string } | null;
  if (event) return { status: event.payload.outcome ?? "completed", replyFromSeq: inputRow?.consumed_seq ?? null };
  // A session that never started fails its waiting message too, but the person should hear that it did not start.
  if (session?.status === "ended" && session.end_reason === "start_failed" && inputRow?.consumed_seq == null) return { status: "failed to start", replyFromSeq: null };
  if (inputRow?.state === "failed") return { status: "failed", replyFromSeq: null };
  if (inputRow?.state === "cancelled") return { status: "interrupted", replyFromSeq: null };
  if (session?.status === "ended") return { status: "ended", replyFromSeq: inputRow?.consumed_seq ?? null };
  const age = (iso?: string) => (iso ? Date.now() - Date.parse(iso) : 0);
  // A host that restarted cannot say whether it took the message. It is not marked failed and not resent: the watcher is told once.
  if (inputRow?.state === "uncertain" && age(inputRow.updated_at) >= UNCERTAIN_GRACE_MS) return { status: "uncertain", replyFromSeq: null };
  // A session asleep with the watched message taken and no end of turn on record: nothing will say how it ended.
  if (session?.status === "sleeping" && inputRow?.consumed_seq != null && age(session.last_seen) >= UNKNOWN_GRACE_MS) return { status: "unknown", replyFromSeq: inputRow.consumed_seq };
  return null;
}

/**
 * The last thing the session said in answer to the watched message: its last assistant text before the next message
 * someone sends it. The host reports a turn only after every line the turn wrote has reached the server, so the reply is
 * in the transcript when the turn's end is.
 */
async function lastReply(client: SupabaseClient, sessionId: string, fromSeq: number | null): Promise<{ text: string; seq: number | null; total: number }> {
  if (fromSeq === null) return { text: "", seq: null, total: 0 };
  const { data, error } = await client.from("session_events").select("seq, kind, payload").eq("session_id", sessionId).in("kind", ["assistant_text", "user_message"]).gt("seq", fromSeq).order("seq", { ascending: true }).limit(200);
  if (error) throw error;
  let text = "";
  let seq: number | null = null;
  for (const row of (data ?? []) as Array<{ seq: number; kind: string; payload: { text?: string; agent_id?: string } }>) {
    if (row.kind === "user_message") break;
    if (row.kind === "assistant_text" && !row.payload.agent_id && row.payload.text) { text = row.payload.text; seq = row.seq; }
  }
  return { text: text.slice(0, REPLY_CHARS), seq, total: text.length };
}

/** What the result says. An outcome that is not known says so, and never reads as a finished reply. */
function resultBody(status: Settled["status"], reply: string, cut: string): string {
  if (status === "uncertain") return "Draft cannot tell whether this session received your message, because its host restarted. It did not resend it. Open the session to check, and send it again if it is missing.";
  if (status === "unknown") return `The session stopped before Draft recorded how its reply ended, so it may be unfinished.${reply ? ` Its last message was: ${reply}${cut}` : " It had written nothing yet."} Open the session to check.`;
  return `${reply || "(no reply)"}${cut}`;
}

async function cancel(client: SupabaseClient, watchId: string, reason: string): Promise<void> {
  const { error } = await client.from("session_watches").update({ status: "cancelled", result: { reason }, settled_at: new Date().toISOString() }).eq("id", watchId).eq("status", "active");
  if (error) throw error;
}

/**
 * Tells each watcher of this session whose watched reply is done, once. The result is a queued message, so an awake
 * watcher takes it at once and a sleeping one is booted. Safe to call at any time and from several places.
 */
export async function deliverWatches(deps: ControlDeps, workspaceId: string, targetSessionId: string): Promise<void> {
  const { client } = deps;
  let watches: WatchRow[];
  try {
    watches = await activeWatches(client, targetSessionId);
  } catch (error) {
    await recordError({ client, workspaceId, sessionId: targetSessionId, operation: "session", code: "watch_lookup_failed", message: "Reading the watches of a session failed", error });
    return;
  }
  for (const watch of watches) {
    try {
      const done = await settledFor(client, watch);
      if (!done) continue;
      const [target, watcher] = await Promise.all([loadSession(client, workspaceId, watch.target_session_id), loadSession(client, workspaceId, watch.watcher_session_id)]);
      if (!target || !watcher || (target.is_home && target.owner_user_id !== watcher.owner_user_id)) {
        await cancel(client, watch.id, "access_lost");
        continue;
      }
      const { text: reply, seq: replySeq, total: replyTotal } = await lastReply(client, target.id, done.replyFromSeq);
      const cut = replySeq !== null && replyTotal > reply.length ? `\n${truncationNote(reply.length, replyTotal, target.id, replySeq)}` : "";
      const url = sessionUrl(deps.appUrl(), target.id);
      const label = target.agent_name ?? (target.title || "Untitled");
      const text = `[Result from session "${label}" (id ${target.id}) — ${done.status}] ${resultBody(done.status, reply, cut)}\nOpen: ${url}`;
      const { data, error } = await client.rpc("deliver_watch_result", {
        p_watch_id: watch.id,
        p_result: { status: done.status, reply, url, childSessionId: target.id, ...(cut ? { replyChars: replyTotal, replySeq } : {}) },
        p_text: text,
        p_expect: done.status === "uncertain" || done.status === "unknown" ? done.status : null,
      });
      if (error) throw error;
      if (data) await wakeSession(deps, workspaceId, watch.watcher_session_id);
    } catch (error) {
      await recordError({ client, workspaceId, sessionId: watch.target_session_id, operation: "session", code: "watch_delivery_failed", message: "Telling a session its watched reply is done failed", error });
    }
  }
}

const WAITING_REQUESTS = 3;
const REQUEST_SUMMARY_CHARS = 200;

export interface OpenRequest {
  requestId: string;
  kind: string;
  summary: string;
  /** The questions a question card asks, by the key an answer goes under. */
  questions: Array<{ key: string; question: string; options: string[] }>;
}

const flat = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** What the person is being asked, in a line: the tool to allow, the questions, or that a plan needs a decision. */
interface RequestPayload {
  requestId?: string;
  kind?: string;
  name?: string;
  input?: unknown;
  questions?: Array<{ key?: string; question?: string; options?: Array<{ label?: string } | string> }>;
  plan?: string;
}

function describeRequest(payload: RequestPayload): string {
  if (payload.kind === "question") return `question: ${flat((payload.questions ?? []).map((q) => q.question ?? "").join(" / "), REQUEST_SUMMARY_CHARS) || "an answer is needed"}`;
  if (payload.kind === "plan") return "a plan needs a decision";
  const input = typeof payload.input === "string" ? payload.input : JSON.stringify(payload.input ?? "");
  return `approval needed: ${payload.name ?? "a tool"} ${flat(input, REQUEST_SUMMARY_CHARS)}`.trim();
}

/**
 * What the watcher may do about a request. A question can be answered with sessions.answer when the person has said what to
 * say. A tool approval or a plan is a person's decision: the watcher asks the person or points them at the session.
 */
function answerGuide(request: OpenRequest): string {
  if (request.kind !== "question") return " Only a person can approve this: ask the person you work for, or tell them to open it.";
  const keys = request.questions.map((q) => `${q.key}: ${flat(q.question, 80)}${q.options.length ? ` (${q.options.join(" | ")})` : ""}`).join("; ");
  return ` If the person you work for has told you the answer, give it with sessions.answer (request ${request.requestId}; ${keys}). Otherwise ask them, or tell them to open it. Do not guess.`;
}

/** Requests the session has posted that nobody has answered yet, oldest first. */
export async function openRequests(client: SupabaseClient, sessionId: string): Promise<OpenRequest[]> {
  const [asked, answered] = await Promise.all([
    client.from("session_events").select("payload").eq("session_id", sessionId).eq("kind", "permission_request").order("seq", { ascending: false }).limit(20),
    client.from("session_events").select("payload").eq("session_id", sessionId).eq("kind", "permission_resolved").order("seq", { ascending: false }).limit(50),
  ]);
  if (asked.error) throw asked.error;
  if (answered.error) throw answered.error;
  const closed = new Set(((answered.data ?? []) as Array<{ payload: { requestId?: string } }>).map((row) => row.payload.requestId));
  return ((asked.data ?? []) as Array<{ payload: RequestPayload }>)
    .filter((row) => row.payload.requestId && !closed.has(row.payload.requestId))
    .map((row) => ({
      requestId: row.payload.requestId!,
      kind: row.payload.kind ?? "approval",
      summary: describeRequest(row.payload),
      questions: (row.payload.questions ?? []).map((q, index) => ({
        key: q.key ?? `q${index}`,
        question: q.question ?? "",
        options: (q.options ?? []).map((option) => (typeof option === "string" ? option : option.label ?? "")).filter(Boolean),
      })),
    }))
    .reverse()
    .slice(0, WAITING_REQUESTS);
}

/**
 * Tells each watcher of this session when it stops for a person's answer or approval, so the watcher does not wait
 * forever. The watch stays active: the result still comes when the reply is done. One notice per watcher and request.
 */
export async function deliverWaiting(deps: ControlDeps, workspaceId: string, targetSessionId: string): Promise<void> {
  const { client } = deps;
  try {
    const watches = await activeWatches(client, targetSessionId);
    if (watches.length === 0) return;
    const [target, requests] = await Promise.all([loadSession(client, workspaceId, targetSessionId), openRequests(client, targetSessionId)]);
    if (!target || requests.length === 0) return;
    const url = sessionUrl(deps.appUrl(), target.id);
    for (const watch of watches) {
      const watcher = await loadSession(client, workspaceId, watch.watcher_session_id);
      if (!watcher || watcher.status === "ended" || (target.is_home && target.owner_user_id !== watcher.owner_user_id)) continue;
      for (const request of requests) {
        const text = `[Session "${peerLabel(target)}" (id ${target.id}) is waiting for a person — ${request.summary}] It cannot continue until someone answers.${answerGuide(request)}\nOpen: ${url}`;
        const { data, error } = await client.rpc("create_session_input", {
          p_session_id: watcher.id,
          p_workspace_id: workspaceId,
          p_author_user_id: watcher.owner_user_id,
          p_author_name: "Draft",
          p_kind: "message",
          p_payload: { text, steer: false, source: { type: "watch_waiting", childSessionId: target.id } },
          p_request_id: `waiting:${watch.id}:${request.requestId}`,
        });
        if (error) throw error;
        if ((data as { state?: string } | null)?.state === "queued") await wakeSession(deps, workspaceId, watcher.id);
      }
    }
  } catch (error) {
    await recordError({ client, workspaceId, sessionId: targetSessionId, operation: "session", code: "watch_waiting_failed", message: "Telling a session that its watched session is waiting for a person failed", error });
  }
}

/**
 * The once-a-minute safety net: retries every active watch. A start that never launched is ended by the cloud
 * reconciler (recoverStuckStarts), and its watch settles here as "failed to start". It pages through
 * all of them by id, so a watch that never settles cannot keep the ones after it from being looked at.
 */
export async function sweepWatches(deps: ControlDeps): Promise<void> {
  const { client } = deps;
  const seen = new Set<string>();
  let after = "";
  for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
    let query = client.from("session_watches").select("id, target_session_id, workspace_id").eq("status", "active").order("id", { ascending: true }).limit(SWEEP_PAGE);
    if (after) query = query.gt("id", after);
    const { data, error: listError } = await query;
    if (listError) throw listError;
    const rows = (data ?? []) as Array<{ id: string; target_session_id: string; workspace_id: string }>;
    for (const row of rows) {
      if (seen.has(row.target_session_id)) continue;
      seen.add(row.target_session_id);
      await deliverWatches(deps, row.workspace_id, row.target_session_id);
      await deliverWaiting(deps, row.workspace_id, row.target_session_id);
    }
    if (rows.length < SWEEP_PAGE) return;
    after = rows[rows.length - 1]!.id;
  }
}
