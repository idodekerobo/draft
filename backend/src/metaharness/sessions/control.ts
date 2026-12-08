import { randomUUID } from "node:crypto";
import { sessionCondition } from "draft-core/session-condition";
import type { LiveSession, LiveSessionStatus } from "draft-core/live-sessions";
import { listUndeliveredInputs } from "./viewer-inputs";
import { HARNESSES, adapterSupportsTarget, interactiveAdapterFor, isHarnessId, requireInteractiveAdapter } from "draft-core/harnesses";
import { cloudCredentialSupported } from "./cloud/harness-credentials";
import { cloudHostId } from "../../auth/with-host-auth";
import { beginCloudSession, folderNameOf, storedSeedOf } from "./cloud/start";
import { endCloudSession, START_FAILED } from "./cloud/launch";
import { parseCloudStart } from "./cloud/parse-start";
import { recordError } from "../../errors/record-error";
import { resolveCloudEnvironmentId } from "../../cloud-environments/store";
import { CloudEnvironmentError } from "../../cloud-environments/validate";
import { assertCanControl, assertCanRead, assertOwnSession, canReadParent, loadSession, type SessionAccessRow } from "./access";
import { messageUrl, sessionUrl } from "./links";
import { ControlRefusal, type ControlCaller, type ControlDeps, type AnswerResult, type InspectInput, type InspectResult, type InterruptResult, type SendResult, type StartResult, type WatchResult } from "./types";
import { NAME_PATTERN, UUID_PATTERN, peerLabel, peerText, taskSummary, teamBrief, teammateJoined, type TeamMember } from "./team";
import { deliverWatches, openRequests } from "./watches";
import { wakeSession } from "./wake";
import { REPLY_PAGE_CHARS, pageOf } from "./reply";

const TITLE_CHARS = 80;
const CHILDREN_LIMIT = 20;
const KNOWN_ADMISSION_REFUSALS = ["too_deep", "too_many_children", "outside_limits", "name_taken", "request_conflict"];
/** The harnesses a started session can run: the ones a cloud session can start on in this deployment. Claude is always first. */
function startableHarnesses(): string[] {
  return HARNESSES.map((h) => h.id).filter((id) => {
    const adapter = interactiveAdapterFor(id);
    return !!adapter && adapterSupportsTarget(adapter, "sandbox") && cloudCredentialSupported(id);
  });
}
const RESERVED_NAMES = new Set(["parent", "lead", "self"]);
const PEER_MESSAGES_PER_MINUTE = 20;
const MINUTE_MS = 60_000;

export interface StartInput {
  task: string;
  requestId: string;
  /** The coding agent to run: claude, codex or pi. Only the ones a cloud session can start on can run as a started session. */
  harness?: string;
  title?: string;
  /** A short handle, unique among the caller's children. Defaults to agent-1, agent-2 and so on. */
  name?: string;
  /** Sessions started with the same team work together: each is told about the others. Without one, a session works alone. */
  team?: string;
  model?: string;
  repo?: string;
  branch?: string;
  network?: "restricted" | "open";
  watch?: boolean;
  /** A Workspace Cloud Environment of the workspace, by name or id: its variables and destinations go to the session. */
  cloudEnvironment?: string;
}

export interface SendInput {
  sessionId: string;
  text: string;
  requestId: string;
  steer?: boolean;
  /** Be told when the reply to this message is done. Only for a Draft session. */
  watch?: boolean;
}

export interface InterruptInput {
  sessionId: string;
  requestId: string;
  children?: boolean;
}

export interface AnswerInput {
  sessionId: string;
  /** The request to answer. Optional when the session has exactly one open. */
  requestId?: string;
  /** For a request with one question: the answer in words. */
  answer?: string;
  /** For any question request: answers by the question's key. */
  answers?: Record<string, string | string[]>;
  /** Skip the question without answering it. */
  decline?: boolean;
}

export interface WatchInput {
  sessionId: string;
  inputId?: string;
}

export interface SessionControl {
  start(caller: ControlCaller, input: StartInput): Promise<StartResult>;
  send(caller: ControlCaller, input: SendInput): Promise<SendResult>;
  inspect(caller: ControlCaller, input: InspectInput): Promise<InspectResult>;
  interrupt(caller: ControlCaller, input: InterruptInput): Promise<InterruptResult>;
  watch(caller: ControlCaller, input: WatchInput): Promise<WatchResult>;
  answer(caller: ControlCaller, input: AnswerInput): Promise<AnswerResult>;
}

const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

export function createSessionControl(deps: ControlDeps): SessionControl {
  const { client } = deps;
  const newId = deps.newId ?? randomUUID;

  /** Only a Draft cloud or Home session can be told a result. A session on someone's computer cannot. */
  async function canBeTold(caller: ControlCaller): Promise<boolean> {
    if (!caller.sessionId || caller.actor !== "agent") return false;
    const own = await loadSession(client, caller.workspaceId, caller.sessionId);
    return own !== null && own.execution_target !== "host";
  }

  /** A session id, or the name of a session the caller started or that its parent started. "parent" is the session that started the caller. */
  async function resolve(caller: ControlCaller, ref: string): Promise<string> {
    if (UUID_PATTERN.test(ref)) return ref;
    if (!caller.sessionId) throw new ControlRefusal("name_unavailable", "Names only work inside a Draft session. Use the session id.");
    const own = await loadSession(client, caller.workspaceId, caller.sessionId);
    if (ref === "parent" || ref === "lead") {
      if (!own?.parent_session_id) throw new ControlRefusal("session_not_found", "This session was not started by another session.");
      return own.parent_session_id;
    }
    const parents = [caller.sessionId, ...(own?.parent_session_id ? [own.parent_session_id] : [])];
    const { data, error } = await client.from("sessions").select("id, parent_session_id, team_name").eq("owner_user_id", caller.userId).eq("agent_name", ref).is("deleted_at", null).in("parent_session_id", parents);
    if (error) throw error;
    // The caller's own children always resolve. A sibling resolves only when both are in the same team.
    const found = ((data ?? []) as Array<{ id: string; parent_session_id: string; team_name: string | null }>)
      .filter((row) => row.parent_session_id === caller.sessionId || (own?.team_name != null && row.team_name === own.team_name));
    if (found.length === 0) throw new ControlRefusal("session_not_found", `No session named "${ref}" among yours or your teammates'.`);
    if (found.length > 1) throw new ControlRefusal("name_ambiguous", `"${ref}" names more than one session. Use the session id.`);
    return found[0]!.id;
  }

  /** The caller's children, for choosing a free name and for telling a new session who its teammates are. */
  type Child = { id: string; agent_name: string | null; status: string; task_summary: string | null; team_name: string | null };
  async function childrenOf(caller: ControlCaller): Promise<Child[]> {
    const { data, error } = await client.from("sessions").select("id, agent_name, status, task_summary, team_name").eq("parent_session_id", caller.sessionId!).is("deleted_at", null);
    if (error) throw error;
    return (data ?? []) as Child[];
  }

  /** The working members of a team under the caller, as a new session's brief lists them. */
  const teamMembers = (children: Child[], team: string, except?: string): TeamMember[] =>
    children.filter((s) => s.team_name === team && s.status !== "ended" && s.agent_name && s.id !== except).map((s) => ({ id: s.id, name: s.agent_name!, status: s.status, summary: s.task_summary }));

  const freeName = (taken: Set<string>): string => {
    for (let n = 1; ; n++) if (!taken.has(`agent-${n}`)) return `agent-${n}`;
  };

  /**
   * Queues a team update for each session in `to`. It does not wake a sleeping session: the update arrives with its next turn.
   * A failed message is recorded and never fails the start.
   */
  async function tellTeam(caller: ControlCaller, about: TeamMember, to: Array<{ id: string }>): Promise<void> {
    for (const other of to) {
      try {
        const { error } = await client.rpc("create_session_input", {
          p_session_id: other.id,
          p_workspace_id: caller.workspaceId,
          p_author_user_id: caller.userId,
          p_author_name: "Draft",
          p_kind: "message",
          p_payload: { text: teammateJoined(about), steer: false, source: { type: "team_update", sessionId: about.id, name: about.name } },
          p_request_id: `team:${about.id}:${other.id}`,
        });
        if (error) throw error;
      } catch (error) {
        await recordError({ client, workspaceId: caller.workspaceId, sessionId: other.id, operation: "session", code: "team_update_failed", message: "Telling a teammate about a new session failed", error });
      }
    }
  }

  /**
   * Tells the team about a new member, and the new member about any teammate its brief missed. Two sessions started at the
   * same moment each read the roster before the other existed, so the roster is read again once this one is admitted.
   */
  async function announce(caller: ControlCaller, newcomer: TeamMember, team: string, briefed: TeamMember[]): Promise<void> {
    try {
      const members = teamMembers(await childrenOf(caller), team, newcomer.id);
      const known = new Set(briefed.map((m) => m.id));
      await tellTeam(caller, newcomer, members);
      for (const missed of members.filter((m) => !known.has(m.id))) await tellTeam(caller, missed, [{ id: newcomer.id }]);
    } catch (error) {
      await recordError({ client, workspaceId: caller.workspaceId, sessionId: newcomer.id, operation: "session", code: "team_update_failed", message: "Reading a team to announce a new session failed", error });
    }
  }

  /** Ends a session that did not start, and fails the message waiting for it, as any ended session does. */
  async function endAfterFailedStart(caller: ControlCaller, sessionId: string): Promise<void> {
    await endCloudSession(client, { workspaceId: caller.workspaceId, sessionId, reason: START_FAILED, now: Date.now });
    const { error } = await client.from("session_inputs").update({ state: "failed", reason: "session_ended", updated_at: new Date().toISOString() }).eq("session_id", sessionId).eq("state", "queued");
    if (error) await recordError({ client, workspaceId: caller.workspaceId, sessionId, operation: "session", code: "delegated_start_cleanup_failed", message: "Failing the waiting task of a session that did not start failed", error });
  }

  async function launch(caller: ControlCaller, sessionId: string, parsed: Parameters<typeof beginCloudSession>[0]): Promise<void> {
    try {
      const begun = await beginCloudSession(parsed, { ...deps.startDeps(), admittedSessionId: sessionId });
      if (!begun.ok) {
        await endAfterFailedStart(caller, sessionId);
      } else {
        await begun.launch;
      }
    } catch (error) {
      await recordError({ client, workspaceId: caller.workspaceId, sessionId, operation: "session", code: "delegated_launch_failed", message: "Launching a session another session started failed", error });
      await endAfterFailedStart(caller, sessionId);
    }
    // A watcher is told the start failed, as it is told any other end.
    await deliverWatches(deps, caller.workspaceId, sessionId);
  }

  /** A clear answer for a harness that cannot run as a started session, so an agent knows what to do instead. */
  function checkHarness(harness: string): void {
    const known = [...HARNESSES.map((h) => h.id), "pi"];
    if (!isHarnessId(harness) && harness !== "pi") throw new ControlRefusal("unknown_harness", `Unknown harness "${harness}". Harnesses: ${known.join(", ")}.`);
    const startable = startableHarnesses();
    if (startable.includes(harness)) return;
    const why = harness === "pi" ? "pi runs only as Home inside Draft's backend" : `${harness} cloud sessions are not available yet`;
    throw new ControlRefusal("not_supported", `A started session cannot run ${harness}: ${why}. Only ${startable.join(", ")} can today. Leave harness out or use ${startable[0]}.`);
  }

  async function start(caller: ControlCaller, input: StartInput): Promise<StartResult> {
    const harness = input.harness ?? startableHarnesses()[0]!;
    checkHarness(harness);
    const parsed = parseCloudStart(
      {
        harness,
        model: input.model ?? null,
        network: input.network ?? "restricted",
        seed: input.repo ? { kind: "repo", gitRemote: input.repo, branch: input.branch } : { kind: "empty" },
      },
      { workspaceId: caller.workspaceId, ownerUserId: caller.userId },
    );
    if (!parsed.ok) throw new ControlRefusal(parsed.error === "harness_not_supported" ? "not_supported" : "invalid_start", `Could not start the session: ${parsed.error}.`);
    const { seed } = parsed.input;
    let cloudEnvironmentId: string | null = null;
    if (input.cloudEnvironment !== undefined) {
      try {
        cloudEnvironmentId = await resolveCloudEnvironmentId(client, caller.workspaceId, input.cloudEnvironment);
      } catch (error) {
        if (error instanceof CloudEnvironmentError) throw new ControlRefusal("cloud_environment_not_found", error.message);
        throw error;
      }
      // Launch reads the pinned id, so a rename between admission and launch changes nothing.
      parsed.input.cloudEnvironment = cloudEnvironmentId;
    }
    if (input.name !== undefined && (!NAME_PATTERN.test(input.name) || RESERVED_NAMES.has(input.name))) {
      throw new ControlRefusal("invalid_name", "A name is up to 40 lowercase letters, digits, - or _, and is not parent, lead or self.");
    }
    if (input.team !== undefined && !NAME_PATTERN.test(input.team)) {
      throw new ControlRefusal("invalid_team", "A team is up to 40 lowercase letters, digits, - or _.");
    }
    const sessionId = newId();
    const watch = (input.watch ?? true) && (await canBeTold(caller));
    const parentSession = caller.sessionId ? await loadSession(client, caller.workspaceId, caller.sessionId) : null;
    const siblings = parentSession ? await childrenOf(caller) : [];
    const name = input.name ?? (parentSession ? freeName(new Set(siblings.map((s) => s.agent_name).filter((n): n is string => n !== null))) : null);
    const team = parentSession ? input.team ?? null : null;
    const teammates = team ? teamMembers(siblings, team) : [];
    // A session another session started is told who it is and who its lead is; in a team, also who its teammates are.
    const task = parentSession && name ? `${input.task}\n\n${teamBrief({ name, parent: { id: parentSession.id, label: peerLabel(parentSession) }, team, teammates })}` : input.task;
    const { data, error } = await client.rpc("admit_delegated_session", {
      p_workspace_id: caller.workspaceId,
      p_owner_user_id: caller.userId,
      p_caller_session_id: caller.sessionId,
      p_requesting_run_id: caller.requestingRun?.id ?? null,
      p_request_id: input.requestId,
      p_task: task,
      p_name: name,
      p_team_name: team,
      p_source: parentSession ? { type: "delegated_task", fromSessionId: parentSession.id } : null,
      p_session: {
        task_summary: taskSummary(input.task),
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
        ...(cloudEnvironmentId ? { cloud_environment_id: cloudEnvironmentId } : {}),
      },
      p_watch: watch,
    });
    if (error) {
      const refusal = KNOWN_ADMISSION_REFUSALS.find((code) => error.message.includes(code));
      if (refusal) throw new ControlRefusal(refusal, ADMISSION_MESSAGES[refusal]);
      throw error;
    }
    const admitted = data as { session_id: string; input_id: string; watch_id: string | null; existing: boolean; status: string; name: string | null };
    // Only the request that admitted the session launches it.
    if (!admitted.existing) {
      void launch(caller, admitted.session_id, parsed.input);
      if (parentSession && admitted.name && team) void announce(caller, { id: admitted.session_id, name: admitted.name, status: admitted.status, summary: taskSummary(input.task) }, team, teammates);
    }
    return {
      session_id: admitted.session_id,
      name: admitted.name,
      input_id: admitted.input_id,
      watch_id: admitted.watch_id,
      status: admitted.status,
      url: sessionUrl(deps.appUrl(), admitted.session_id),
      last_reply_url: null,
      existing: admitted.existing,
    };
  }

  async function send(caller: ControlCaller, input: SendInput): Promise<SendResult> {
    const session = assertCanControl(caller, await loadSession(client, caller.workspaceId, await resolve(caller, input.sessionId)));
    if (input.watch && !(await canBeTold(caller))) throw new ControlRefusal("watch_unavailable", "Only a Draft session can be told when a reply is done. Send without watch and poll sessions.inspect.");
    let payload: Record<string, unknown> = { text: input.text, steer: input.steer === true };
    if (caller.actor === "agent" && caller.sessionId && caller.sessionId !== session.id) {
      await checkPeerRate(caller.sessionId);
      const sender = await loadSession(client, caller.workspaceId, caller.sessionId);
      const label = sender ? peerLabel(sender) : "a teammate";
      payload = { ...payload, text: peerText({ id: caller.sessionId, label }, input.text), source: { type: "peer_message", fromSessionId: caller.sessionId, fromName: label } };
    }
    const { data, error } = await client.rpc("create_session_input", {
      p_session_id: session.id,
      p_workspace_id: caller.workspaceId,
      p_author_user_id: caller.userId,
      p_author_name: caller.actor === "agent" ? "Draft" : null,
      p_kind: "message",
      p_payload: payload,
      p_request_id: input.requestId,
    });
    if (error) throw mapDbError(error);
    const stored = data as { id: string; state: string };
    const watchId = input.watch ? await ensureWatch(caller, session, stored.id) : null;
    return { input_id: stored.id, watch_id: watchId, state: stored.state, woke: await wakeSession(deps, caller.workspaceId, session.id) };
  }

  /** A session may send only so many messages a minute to other sessions, so two agents cannot talk each other into a loop. */
  async function checkPeerRate(senderId: string): Promise<void> {
    const since = new Date(Date.now() - MINUTE_MS).toISOString();
    const { data, error } = await client.from("session_inputs").select("id").contains("payload", { source: { type: "peer_message", fromSessionId: senderId } }).gt("created_at", since).limit(PEER_MESSAGES_PER_MINUTE);
    if (error) throw error;
    if ((data ?? []).length >= PEER_MESSAGES_PER_MINUTE) throw new ControlRefusal("rate_limited", `Sessions can send ${PEER_MESSAGES_PER_MINUTE} messages a minute to other sessions. Wait, and combine what you need into fewer messages.`);
  }

  async function lastSettled(sessionId: string) {
    const { data, error } = await client.from("session_events").select("seq, payload").eq("session_id", sessionId).eq("kind", "turn_settled").order("seq", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data as { seq: number; payload: { outcome?: "completed" | "interrupted" | "failed" } } | null;
  }

  /** The session's own reply: the one at `seq`, or the latest. Text from a subagent it ran is left out, as in the result a watcher is sent. */
  async function replyRows(sessionId: string, seq: number | undefined): Promise<{ seq: number; payload: { text?: string } } | null> {
    let query = client.from("session_events").select("seq, payload").eq("session_id", sessionId).eq("kind", "assistant_text");
    query = seq !== undefined ? query.eq("seq", seq) : query.order("seq", { ascending: false }).limit(20);
    const { data, error } = await query;
    if (error) throw error;
    const rows = (data ?? []) as Array<{ seq: number; payload: { text?: string; agent_id?: string } }>;
    return rows.find((row) => row.payload.text && !row.payload.agent_id) ?? null;
  }

  async function inspect(caller: ControlCaller, input: InspectInput): Promise<InspectResult> {
    const session = assertCanRead(caller, await loadSession(client, caller.workspaceId, await resolve(caller, input.sessionId)));
    const settled = await lastSettled(session.id);
    const [reply, running, children, parent, failedInputs] = await Promise.all([
      replyRows(session.id, input.replySeq),
      client.from("session_inputs").select("id", { count: "exact", head: true }).eq("session_id", session.id).eq("kind", "message").or(`state.eq.delivering,consumed_seq.gt.${settled?.seq ?? 0}`),
      client.from("sessions").select("id, agent_name, title, status").eq("parent_session_id", session.id).is("deleted_at", null).order("started_at", { ascending: false }).limit(CHILDREN_LIMIT),
      session.parent_session_id ? canReadParent(client, caller.workspaceId, caller.userId, session.parent_session_id) : Promise.resolve(null),
      listUndeliveredInputs(client, caller.workspaceId, session.id, caller.userId),
    ]);
    for (const result of [running, children]) if (result.error) throw result.error;
    const replyRow = reply;
    const replyText = replyRow?.payload.text ?? null;
    const replyOffset = Math.min(input.replyOffset ?? 0, replyText?.length ?? 0);
    const replyPage = replyText ? pageOf(replyText, replyOffset, input.replyLimit ?? REPLY_PAGE_CHARS) : null;
    let siblings: InspectResult["siblings"] = [];
    if (parent && session.team_name) {
      const { data, error } = await client.from("sessions").select("id, agent_name, title, status, task_summary").eq("parent_session_id", parent.id).eq("team_name", session.team_name).is("deleted_at", null).neq("status", "ended").neq("id", session.id).limit(CHILDREN_LIMIT);
      if (error) throw error;
      siblings = ((data ?? []) as Array<{ id: string; agent_name: string | null; title: string | null; status: string; task_summary: string | null }>)
        .map((row) => ({ session_id: row.id, name: row.agent_name, title: row.title, status: row.status, doing: row.task_summary }));
    }
    const awake = session.status === "live" || session.status === "starting";
    const condition = sessionCondition({ ...session, status: session.status as LiveSessionStatus, execution_target: session.execution_target as LiveSession["execution_target"] }, failedInputs, Date.now());
    return {
      session_id: session.id,
      name: session.agent_name,
      title: session.title,
      status: session.status,
      condition: { key: condition.key, label: condition.label, detail: condition.detail },
      undelivered: condition.undelivered.map((input) => ({ input_id: input.inputId, mine: input.mine, line: input.line })),
      harness: session.harness,
      turn: awake && (running.count ?? 0) > 0 ? "running" : "idle",
      open_approvals: session.open_approval_count,
      last_reply: replyPage?.text ?? null,
      last_reply_seq: replyRow?.seq ?? null,
      last_reply_total_chars: replyText?.length ?? null,
      last_reply_next_offset: replyPage?.nextOffset ?? null,
      last_turn_outcome: settled?.payload.outcome ?? null,
      children: ((children.data ?? []) as Array<{ id: string; agent_name: string | null; title: string | null; status: string }>).map((row) => ({ session_id: row.id, name: row.agent_name, title: row.title, status: row.status })),
      siblings,
      parent: session.parent_session_id ? (parent ? { id: parent.id, name: parent.agent_name, title: parent.title } : { started_by: "Draft" }) : null,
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
    const session = assertCanControl(caller, await loadSession(client, caller.workspaceId, await resolve(caller, input.sessionId)));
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
    const session = assertOwnSession(caller, await loadSession(client, caller.workspaceId, await resolve(caller, input.sessionId)));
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
    const watchId = await ensureWatch(caller, session, inputId);
    return { watch_id: watchId, target_input_id: inputId };
  }

  /** One active watch per watcher and message. The reply may already be done, and then the result is delivered at once. */
  async function ensureWatch(caller: ControlCaller, target: SessionAccessRow, inputId: string): Promise<string> {
    const watcherId = caller.sessionId!;
    const existing = await client.from("session_watches").select("id").eq("watcher_session_id", watcherId).eq("target_input_id", inputId).eq("status", "active").maybeSingle();
    if (existing.error) throw existing.error;
    let watchId = (existing.data as { id: string } | null)?.id;
    if (!watchId) {
      const { data, error } = await client
        .from("session_watches")
        .insert({ workspace_id: caller.workspaceId, watcher_session_id: watcherId, target_session_id: target.id, target_input_id: inputId, created_by_run_id: caller.requestingRun?.id ?? null })
        .select("id")
        .single();
      if (error) throw error;
      watchId = (data as { id: string }).id;
    }
    await deliverWatches(deps, caller.workspaceId, target.id);
    return watchId;
  }

  /**
   * Answers a question one of the owner's sessions asked a person, for the agent that was told what to say. Approving a tool
   * or a plan stays with a person.
   */
  async function answer(caller: ControlCaller, input: AnswerInput): Promise<AnswerResult> {
    const session = assertOwnSession(caller, await loadSession(client, caller.workspaceId, await resolve(caller, input.sessionId)));
    const open = await openRequests(client, session.id);
    const request = input.requestId ? open.find((r) => r.requestId === input.requestId) : open.length === 1 ? open[0] : undefined;
    if (!request) {
      if (!input.requestId && open.length > 1) throw new ControlRefusal("request_ambiguous", `That session has ${open.length} open requests (${open.map((r) => r.requestId).join(", ")}). Give request_id.`);
      throw new ControlRefusal("no_open_request", input.requestId ? "That request is not open any more." : "That session is not waiting for an answer.");
    }
    if (request.kind !== "question") throw new ControlRefusal("needs_person", "Only a person can approve a tool or a plan. Ask the person you work for, or tell them to open the session.");
    let answers: Record<string, string | string[]> | null = null;
    if (!input.decline) {
      if (input.answers && Object.keys(input.answers).length > 0) answers = input.answers;
      else if (input.answer?.trim() && request.questions.length === 1) answers = { [request.questions[0]!.key]: input.answer.trim() };
      else throw new ControlRefusal("invalid_answer", request.questions.length === 1 ? "Give the answer." : `Give answers by key: ${request.questions.map((q) => q.key).join(", ")}.`);
      const missing = request.questions.filter((q) => answers![q.key] === undefined);
      if (missing.length > 0) throw new ControlRefusal("invalid_answer", `No answer for ${missing.map((q) => q.key).join(", ")}.`);
    }
    const { data, error } = await client.rpc("create_permission_decision", {
      p_session_id: session.id,
      p_workspace_id: caller.workspaceId,
      p_author_user_id: caller.userId,
      p_author_name: "Draft",
      p_request_id: request.requestId,
      p_decision: input.decline ? "deny" : "allow",
      p_answers: answers,
      p_message: null,
      p_scope: null,
      p_permission_mode: null,
    });
    if (error) throw mapDbError(error);
    const outcome = (data as { outcome?: string } | null)?.outcome;
    if (outcome === "already_decided") throw new ControlRefusal("already_answered", "A person already answered it.");
    if (outcome !== "created") throw new ControlRefusal("request_closed", "That request closed before the answer arrived.");
    await wakeSession(deps, caller.workspaceId, session.id);
    return { answered: true, request_id: request.requestId, answers };
  }

  return { start, send, inspect, interrupt, watch, answer };
}

const ADMISSION_MESSAGES: Record<string, string> = {
  too_deep: "Sessions started by sessions can nest two levels. Do the work in this session instead.",
  too_many_children: "Five started sessions are already running for your owner. Wait for one to finish.",
  outside_limits: "This run has already started three sessions.",
  name_taken: "One of your sessions already has that name. Names are unique among the sessions you started.",
  request_conflict: "That request_id already started a different session. Use a new request_id for a new session.",
};

/** Maps the database's refusals to the codes the tools and routes use. */
function mapDbError(error: { message: string }): Error {
  for (const code of ["session_not_found", "session_ended", "routine_read_only", "queue_full"]) {
    if (error.message.includes(code)) return new ControlRefusal(code);
  }
  return error as unknown as Error;
}
