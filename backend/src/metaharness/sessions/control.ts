import { randomUUID } from "node:crypto";
import { requireInteractiveAdapter } from "draft-core/harnesses";
import { cloudHostId } from "../../auth/with-host-auth";
import { beginCloudSession, folderNameOf, storedSeedOf } from "../../cloud-sessions/start";
import { endCloudSession, START_FAILED } from "../../cloud-sessions/launch";
import { parseCloudStart } from "../../cloud-sessions/parse-start";
import { recordError } from "../../errors/record-error";
import { assertCanControl, assertCanRead, assertOwnSession, canReadParent, loadSession, type SessionAccessRow } from "./access";
import { messageUrl, sessionUrl } from "./links";
import { ControlRefusal, type ControlCaller, type ControlDeps, type InspectResult, type InterruptResult, type SendResult, type StartResult, type WatchResult } from "./types";
import { deliverWatches } from "./watches";
import { wakeSession } from "./wake";

const LAST_REPLY_BYTES = 2_048;
const TITLE_CHARS = 80;
const CHILDREN_LIMIT = 20;
const KNOWN_ADMISSION_REFUSALS = ["too_deep", "too_many_children", "outside_limits"];

export interface StartInput {
  task: string;
  requestId: string;
  title?: string;
  model?: string;
  repo?: string;
  branch?: string;
  network?: "restricted" | "open";
  watch?: boolean;
}

export interface SendInput {
  sessionId: string;
  text: string;
  requestId: string;
  steer?: boolean;
}

export interface InterruptInput {
  sessionId: string;
  requestId: string;
  children?: boolean;
}

export interface WatchInput {
  sessionId: string;
  inputId?: string;
}

export interface SessionControl {
  start(caller: ControlCaller, input: StartInput): Promise<StartResult>;
  send(caller: ControlCaller, input: SendInput): Promise<SendResult>;
  inspect(caller: ControlCaller, input: { sessionId: string }): Promise<InspectResult>;
  interrupt(caller: ControlCaller, input: InterruptInput): Promise<InterruptResult>;
  watch(caller: ControlCaller, input: WatchInput): Promise<WatchResult>;
}

const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** Cuts to a byte budget without splitting a character. */
function truncateBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  return bytes.subarray(0, max).toString("utf8").replace(/�+$/, "");
}

export function createSessionControl(deps: ControlDeps): SessionControl {
  const { client } = deps;
  const newId = deps.newId ?? randomUUID;

  /** Only a Draft cloud or Home session can be told a result. A session on someone's computer cannot. */
  async function canBeTold(caller: ControlCaller): Promise<boolean> {
    if (!caller.sessionId || caller.actor !== "agent") return false;
    const own = await loadSession(client, caller.workspaceId, caller.sessionId);
    return own !== null && own.execution_target !== "host";
  }

  async function launch(caller: ControlCaller, sessionId: string, parsed: Parameters<typeof beginCloudSession>[0]): Promise<void> {
    try {
      const begun = await beginCloudSession(parsed, { ...deps.startDeps(), admittedSessionId: sessionId });
      if (!begun.ok) {
        await endCloudSession(client, { workspaceId: caller.workspaceId, sessionId, reason: START_FAILED, now: Date.now });
      } else {
        await begun.launch;
      }
    } catch (error) {
      await recordError({ client, workspaceId: caller.workspaceId, sessionId, operation: "session", code: "delegated_launch_failed", message: "Launching a session another session started failed", error });
      await endCloudSession(client, { workspaceId: caller.workspaceId, sessionId, reason: START_FAILED, now: Date.now });
    }
    // A watcher is told the start failed, as it is told any other end.
    await deliverWatches(deps, caller.workspaceId, sessionId);
  }

  async function start(caller: ControlCaller, input: StartInput): Promise<StartResult> {
    const parsed = parseCloudStart(
      {
        harness: "claude",
        model: input.model ?? null,
        network: input.network ?? "restricted",
        seed: input.repo ? { kind: "repo", gitRemote: input.repo, branch: input.branch } : { kind: "empty" },
      },
      { workspaceId: caller.workspaceId, ownerUserId: caller.userId },
    );
    if (!parsed.ok) throw new ControlRefusal(parsed.error === "harness_not_supported" ? "not_supported" : "invalid_start", `Could not start the session: ${parsed.error}.`);
    const { seed } = parsed.input;
    const sessionId = newId();
    const watch = (input.watch ?? true) && (await canBeTold(caller));
    const { data, error } = await client.rpc("admit_delegated_session", {
      p_workspace_id: caller.workspaceId,
      p_owner_user_id: caller.userId,
      p_caller_session_id: caller.sessionId,
      p_requesting_run_id: caller.requestingRun?.id ?? null,
      p_request_id: input.requestId,
      p_task: input.task,
      p_session: {
        id: sessionId,
        harness: parsed.input.harness,
        model: parsed.input.model,
        reasoning_effort: parsed.input.reasoningEffort,
        host_id: cloudHostId(sessionId),
        git_remote: seed.kind === "repo" ? seed.gitRemote : null,
        folder_name: folderNameOf(seed),
        title: input.title ? oneLine(input.title, TITLE_CHARS) : oneLine(input.task, TITLE_CHARS),
        seed: storedSeedOf(seed),
        execution_target: "sandbox",
        adapter_id: requireInteractiveAdapter(parsed.input.harness).id,
      },
      p_watch: watch,
    });
    if (error) {
      const refusal = KNOWN_ADMISSION_REFUSALS.find((code) => error.message.includes(code));
      if (refusal) throw new ControlRefusal(refusal, ADMISSION_MESSAGES[refusal]);
      throw error;
    }
    const admitted = data as { session_id: string; input_id: string; watch_id: string | null; existing: boolean; status: string };
    // Only the request that admitted the session launches it.
    if (!admitted.existing) void launch(caller, admitted.session_id, parsed.input);
    return {
      session_id: admitted.session_id,
      input_id: admitted.input_id,
      watch_id: admitted.watch_id,
      status: admitted.status,
      url: sessionUrl(deps.appUrl(), admitted.session_id),
      last_reply_url: null,
      existing: admitted.existing,
    };
  }

  async function send(caller: ControlCaller, input: SendInput): Promise<SendResult> {
    const session = assertCanControl(caller, await loadSession(client, caller.workspaceId, input.sessionId));
    const { data, error } = await client.rpc("create_session_input", {
      p_session_id: session.id,
      p_workspace_id: caller.workspaceId,
      p_author_user_id: caller.userId,
      p_author_name: caller.actor === "agent" ? "Draft" : null,
      p_kind: "message",
      p_payload: { text: input.text, steer: input.steer === true },
      p_request_id: input.requestId,
    });
    if (error) throw mapDbError(error);
    const stored = data as { id: string; state: string };
    return { input_id: stored.id, state: stored.state, woke: await wakeSession(deps, caller.workspaceId, session.id) };
  }

  async function lastSettled(sessionId: string) {
    const { data, error } = await client.from("session_events").select("seq, payload").eq("session_id", sessionId).eq("kind", "turn_settled").order("seq", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data as { seq: number; payload: { outcome?: "completed" | "interrupted" | "failed" } } | null;
  }

  async function inspect(caller: ControlCaller, input: { sessionId: string }): Promise<InspectResult> {
    const session = assertCanRead(caller, await loadSession(client, caller.workspaceId, input.sessionId));
    const settled = await lastSettled(session.id);
    const [reply, running, children, parent] = await Promise.all([
      client.from("session_events").select("seq, payload").eq("session_id", session.id).eq("kind", "assistant_text").order("seq", { ascending: false }).limit(1).maybeSingle(),
      client.from("session_inputs").select("id", { count: "exact", head: true }).eq("session_id", session.id).eq("kind", "message").or(`state.eq.delivering,consumed_seq.gt.${settled?.seq ?? 0}`),
      client.from("sessions").select("id, title, status").eq("parent_session_id", session.id).is("deleted_at", null).order("started_at", { ascending: false }).limit(CHILDREN_LIMIT),
      session.parent_session_id ? canReadParent(client, caller.workspaceId, caller.userId, session.parent_session_id) : Promise.resolve(null),
    ]);
    for (const result of [reply, running, children]) if (result.error) throw result.error;
    const replyRow = reply.data as { seq: number; payload: { text?: string } } | null;
    const awake = session.status === "live" || session.status === "starting";
    return {
      session_id: session.id,
      title: session.title,
      status: session.status,
      harness: session.harness,
      turn: awake && (running.count ?? 0) > 0 ? "running" : "idle",
      open_approvals: session.open_approval_count,
      last_reply: replyRow?.payload.text ? truncateBytes(replyRow.payload.text, LAST_REPLY_BYTES) : null,
      last_turn_outcome: settled?.payload.outcome ?? null,
      children: ((children.data ?? []) as Array<{ id: string; title: string | null; status: string }>).map((row) => ({ session_id: row.id, title: row.title, status: row.status })),
      parent: session.parent_session_id ? (parent ? { id: parent.id, title: parent.title } : { started_by: "Draft" }) : null,
      url: sessionUrl(deps.appUrl(), session.id),
      last_reply_url: replyRow ? messageUrl(deps.appUrl(), session.id, replyRow.seq) : null,
    };
  }

  async function stopOne(caller: ControlCaller, session: SessionAccessRow, requestId: string): Promise<string | null> {
    if (session.status === "ended") return "ended";
    if (session.execution_target === "sandbox" && session.status === "sleeping") return "sleeping";
    const { error } = await client.rpc("create_session_input", {
      p_session_id: session.id,
      p_workspace_id: caller.workspaceId,
      p_author_user_id: caller.userId,
      p_author_name: caller.actor === "agent" ? "Draft" : null,
      p_kind: "stop",
      p_payload: {},
      p_request_id: `${requestId}:stop:${session.id}`,
    });
    if (error) throw mapDbError(error);
    return null;
  }

  /** Stops telling `watcherId` about these sessions, and withdraws result messages it has not taken yet. */
  async function cancelWatches(watcherId: string, targetIds: string[]): Promise<number> {
    const { data, error } = await client
      .from("session_watches")
      .update({ status: "cancelled", settled_at: new Date().toISOString() })
      .eq("watcher_session_id", watcherId)
      .in("target_session_id", targetIds)
      .eq("status", "active")
      .select("id");
    if (error) throw error;
    const { data: delivered, error: deliveredError } = await client
      .from("session_watches")
      .select("delivered_input_id")
      .eq("watcher_session_id", watcherId)
      .in("target_session_id", targetIds)
      .eq("status", "delivered")
      .not("delivered_input_id", "is", null);
    if (deliveredError) throw deliveredError;
    for (const row of (delivered ?? []) as Array<{ delivered_input_id: string }>) {
      const { error: transitionError } = await client.rpc("transition_session_input", {
        p_input_id: row.delivered_input_id,
        p_session_id: watcherId,
        p_from: ["queued"],
        p_to: "cancelled",
        p_reason: null,
        p_consumed_seq: null,
      });
      if (transitionError) throw transitionError;
    }
    return (data ?? []).length;
  }

  async function interrupt(caller: ControlCaller, input: InterruptInput): Promise<InterruptResult> {
    const session = assertCanControl(caller, await loadSession(client, caller.workspaceId, input.sessionId));
    const targets: SessionAccessRow[] = [session];
    if (input.children) {
      const { data, error } = await client.from("sessions").select("id").eq("parent_session_id", session.id).is("deleted_at", null).neq("status", "ended").limit(CHILDREN_LIMIT);
      if (error) throw error;
      for (const row of (data ?? []) as Array<{ id: string }>) {
        const child = await loadSession(client, caller.workspaceId, row.id);
        if (child && (caller.actor === "person" || child.owner_user_id === caller.userId)) targets.push(child);
      }
    }
    const result: InterruptResult = { stopped: [], skipped: [], watches_cancelled: 0 };
    // Cancelled first, so a result that lands after the stop is withdrawn instead of woken on.
    if (caller.sessionId) result.watches_cancelled = await cancelWatches(caller.sessionId, targets.map((target) => target.id));
    for (const target of targets) {
      const skipped = await stopOne(caller, target, input.requestId);
      if (skipped) {
        result.skipped.push({ session_id: target.id, reason: skipped });
        continue;
      }
      result.stopped.push(target.id);
      await wakeSession(deps, caller.workspaceId, target.id);
    }
    return result;
  }

  async function watch(caller: ControlCaller, input: WatchInput): Promise<WatchResult> {
    if (!(await canBeTold(caller))) throw new ControlRefusal("watch_unavailable", "Only a Draft session can be told when another session's reply is done. Poll sessions.inspect instead.");
    const session = assertOwnSession(caller, await loadSession(client, caller.workspaceId, input.sessionId));
    const watcherId = caller.sessionId!;
    let inputId = input.inputId;
    if (inputId) {
      const { data, error } = await client.from("session_inputs").select("id").eq("id", inputId).eq("session_id", session.id).eq("kind", "message").maybeSingle();
      if (error) throw error;
      if (!data) throw new ControlRefusal("input_not_found", "That message is not in this session.");
    } else {
      const { data, error } = await client.from("session_inputs").select("id").eq("session_id", session.id).eq("kind", "message").order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      if (!data) throw new ControlRefusal("input_not_found", "That session has no message to wait for.");
      inputId = (data as { id: string }).id;
    }
    const existing = await client.from("session_watches").select("id").eq("watcher_session_id", watcherId).eq("target_input_id", inputId).eq("status", "active").maybeSingle();
    if (existing.error) throw existing.error;
    let watchId = (existing.data as { id: string } | null)?.id;
    if (!watchId) {
      const { data, error } = await client
        .from("session_watches")
        .insert({ workspace_id: caller.workspaceId, watcher_session_id: watcherId, target_session_id: session.id, target_input_id: inputId, created_by_run_id: caller.requestingRun?.id ?? null })
        .select("id")
        .single();
      if (error) throw error;
      watchId = (data as { id: string }).id;
    }
    // The reply may already be done.
    await deliverWatches(deps, caller.workspaceId, session.id);
    return { watch_id: watchId, target_input_id: inputId };
  }

  return { start, send, inspect, interrupt, watch };
}

const ADMISSION_MESSAGES: Record<string, string> = {
  too_deep: "Sessions started by sessions can nest two levels. Do the work in this session instead.",
  too_many_children: "Five started sessions are already running for your owner. Wait for one to finish.",
  outside_limits: "This run has already started three sessions.",
};

/** Maps the database's refusals to the codes the tools and routes use. */
function mapDbError(error: { message: string }): Error {
  for (const code of ["session_not_found", "session_ended", "routine_read_only", "queue_full"]) {
    if (error.message.includes(code)) return new ControlRefusal(code);
  }
  return error as unknown as Error;
}
