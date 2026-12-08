import type { HostWait } from "./input-status";
import { TEAM_BRIEF_MARKER, splitAuthor, stripAttachedLines, type AttachmentInfo } from "draft-core/live-sessions";
import type { AnswerValue, ApprovalKind, ComposerInput, LiveQuestion, LiveSessionEvent } from "./types";

export type StreamItem =
  | { type: "user"; seq: number; at: string; text: string; /** The files sent with the message, in order. */ attachments: AttachmentInfo[]; agentId: string | null; /** Set when someone sent it through Draft. */ author: string | null; authorUserId: string | null; /** The sender's current name. Wins over `author`, a name saved in the text at send time. */ authorName: string | null; /** Set when Draft wrote it for the session: a watched result, a note that a watched session is waiting, a teammate's message, a lead's task or a team update. */ source: import("draft-core/live-sessions").MessageSource | null; /** For a lead's task: the brief Draft added after it, shown apart. */ brief?: string | null }
  | { type: "assistant"; seq: number; at: string; text: string; agentId: string | null }
  | { type: "thinking"; seq: number; text: string; agentId: string | null }
  | { type: "note"; seq: number; text: string; interruptedBy?: { id: string; name: string } }
  /** A message from another agent in the team. People's messages are `user`. */
  | { type: "agent_message"; seq: number; at: string; from: string; kind: "idle" | "message" | "handback"; summary: string | null; text: string; agentId: string | null }
  | { type: "pending"; key: string; input: ComposerInput; author: string; ownerName: string; hostWait: HostWait }
  /** Text the agent is writing now. It stands in the stream until the stored message replaces it. */
  | { type: "live"; messageId: string; text: string }
  | {
      type: "approval";
      seq: number;
      requestId: string;
      /** Requests posted before kinds existed have none and count as plain approvals. */
      kind: ApprovalKind;
      tool: string;
      summary: string;
      input: unknown;
      questions: LiveQuestion[];
      plan: string | null;
      allowSession: boolean;
      /** For a plan: the mode the session is in. */
      permissionMode: string | null;
      /** Null while the request waits for an answer. */
      resolved: {
        reason: string;
        decision: "allow" | "deny" | null;
        byName: string | null;
        at: string;
        answers: Record<string, AnswerValue> | null;
        permissionMode: string | null;
      } | null;
    }
  | {
      type: "tool";
      seq: number;
      name: string;
      summary: string;
      input: unknown;
      /** Null until the result arrives. */
      result: { text: string; isError: boolean; truncated: boolean } | null;
      /** For a session the agent started: where to find it. Read from the tool's result. */
      delegated?: DelegatedSession;
      agentId: string | null;
      /** The sub-agent's own items, for a tool call that started one. */
      children?: StreamItem[];
      agent?: import("./types").SessionAgentSummary;
    };

/** Splits the brief Draft adds after a started session's task from the task itself. */
export function splitBrief(text: string): { task: string; brief: string | null } {
  const at = text.indexOf(TEAM_BRIEF_MARKER);
  if (at < 0) return { task: text, brief: null };
  return { task: text.slice(0, at).trimEnd(), brief: text.slice(at + TEAM_BRIEF_MARKER.length).trim() };
}

/** A session an agent started, as its start result names it. */
export interface DelegatedSession {
  sessionId: string;
  title: string | null;
  url: string | null;
}

const START_TOOLS = new Set(["sessions_start", "sessions.start"]);

function delegatedFrom(name: string, result: { text: string; isError: boolean }, input: unknown): DelegatedSession | undefined {
  if (!START_TOOLS.has(name) || result.isError) return undefined;
  try {
    const out = JSON.parse(result.text) as { session_id?: unknown; url?: unknown };
    if (typeof out.session_id !== "string") return undefined;
    const given = (input as { name?: unknown; title?: unknown; task?: unknown } | null) ?? {};
    const title = typeof given.name === "string" ? given.name : typeof given.title === "string" ? given.title : typeof given.task === "string" ? oneLine(given.task) : null;
    return { sessionId: out.session_id, title, url: typeof out.url === "string" ? out.url : null };
  } catch {
    return undefined;
  }
}

export type DelegatedStatus = "running" | "waiting" | "finished" | "failed" | "unclear";

const RESULT_STATUS = /^\[Result from session "[\s\S]*?"(?: \(id [^)]*\))? — (completed|interrupted|failed to start|failed|ended|uncertain|unknown)\]/;

/** Running until a result message for the session shows up in the thread, then finished or failed. Waiting is for an open approval. */
export function delegatedStatus(items: StreamItem[], sessionId: string, waiting: ReadonlySet<string> = new Set()): DelegatedStatus {
  for (const item of items) {
    if (item.type !== "user" || item.source?.type !== "watch_result" || item.source.childSessionId !== sessionId) continue;
    const outcome = RESULT_STATUS.exec(item.text)?.[1];
    return outcome === "completed" || outcome === "ended" ? "finished" : outcome === "uncertain" || outcome === "unknown" ? "unclear" : "failed";
  }
  return waiting.has(sessionId) ? "waiting" : "running";
}

const SUMMARY_MAX_CHARS = 100;
const SUMMARY_KEYS = ["command", "file_path", "path", "pattern", "query", "url", "description", "prompt"];

export function oneLine(value: string): string {
  const line = value.split("\n").find((l) => l.trim())?.trim() ?? "";
  return line.length > SUMMARY_MAX_CHARS ? `${line.slice(0, SUMMARY_MAX_CHARS)}…` : line;
}

/** A short label for what a tool call is acting on. */
export function toolSummary(input: unknown): string {
  if (!input || typeof input !== "object") return typeof input === "string" ? oneLine(input) : "";
  const record = input as Record<string, unknown>;
  for (const key of SUMMARY_KEYS) {
    if (typeof record[key] === "string" && record[key]) return oneLine(record[key] as string);
  }
  const first = Object.values(record).find((v) => typeof v === "string" && v);
  return typeof first === "string" ? oneLine(first) : "";
}

const PREFIX_CHARS = 60;

/** Letters and digits only, so Markdown marks and spacing do not stop two copies of a message from matching. */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function sameMessage(a: string, b: string): boolean {
  if (a === b) return true;
  return a.length >= PREFIX_CHARS && b.length >= PREFIX_CHARS && a.slice(0, PREFIX_CHARS) === b.slice(0, PREFIX_CHARS);
}

const AGENT_TOOLS = new Set(["Agent", "Task"]);
// A sub-agent call says `agentId: …`. A team member's call says `agent_id: …`.
const LAUNCHED_AGENT_ID = /agent_?[iI]d:\s*([A-Za-z0-9_-]+)/;
const TEAM_LEAD = "team-lead";

/**
 * Moves each sub-agent's items under the tool call that started it, found by the agent id in the
 * call's result. A run with no such call gets a block of its own, so nothing sits loose in the stream.
 */
function nestAgentRuns(items: StreamItem[]): StreamItem[] {
  const hosts = new Map<string, Extract<StreamItem, { type: "tool" }>>();
  for (const item of items) {
    if (item.type !== "tool" || item.agentId !== null || !AGENT_TOOLS.has(item.name)) continue;
    const id = item.result ? LAUNCHED_AGENT_ID.exec(item.result.text)?.[1] : undefined;
    if (id && !hosts.has(id)) hosts.set(id, item);
  }
  const launched = new Set(hosts.values());
  const out: StreamItem[] = [];
  for (const item of items) {
    if (!("agentId" in item) || item.agentId === null) {
      out.push(item);
      continue;
    }
    const id = item.agentId;
    let host = hosts.get(id);
    if (!host) {
      host = { type: "tool", seq: item.seq, name: "Sub-agent", summary: "", input: null, result: { text: "", isError: false, truncated: false }, agentId: null, children: [] };
      hosts.set(id, host);
      out.push(host);
    }
    // A launched agent's prompt is already in the call's input. A team member's arrives as the lead's message.
    if (item.type === "user" && launched.has(host)) continue;
    if (item.type === "agent_message" && item.from === TEAM_LEAD && launched.has(host) && !host.children?.length) continue;
    (host.children ??= []).push(item);
  }
  return out;
}

/** Turns the event log into display items. A tool result joins its tool call by id. */
export function buildStreamItems(events: LiveSessionEvent[], scoped = false): StreamItem[] {
  const items: StreamItem[] = [];
  const toolsById = new Map<string, Extract<StreamItem, { type: "tool" }>>();
  const approvalsById = new Map<string, Extract<StreamItem, { type: "approval" }>>();
  // Early copies of messages that end in a request. The transcript's own copy arrives after the request ends and is dropped.
  const previews: string[] = [];

  for (const event of events) {
    const { payload } = event;
    const agentId = payload.agent_id ?? null;

    switch (event.kind) {
      case "user_message":
        previews.length = 0;
        {
          const sent = splitAuthor(payload.text ?? "");
          // A message sent through Draft has the host's path lines after it. They mean nothing to a viewer, who sees the files.
          const text = sent.author ? stripAttachedLines(sent.text) : sent.text;
          const { task, brief } = splitBrief(text);
          items.push({ type: "user", seq: event.seq, at: event.created_at, ...sent, text: task, brief, attachments: event.attachments ?? [], authorUserId: event.author_user_id ?? null, source: event.source ?? null, authorName: event.author_name ?? null, agentId });
        }
        break;
      case "assistant_text": {
        if (payload.preview) previews.push(plain(payload.text ?? ""));
        else if (previews.length > 0) {
          const key = plain(payload.text ?? "");
          const match = previews.findIndex((p) => sameMessage(p, key));
          if (match >= 0) {
            previews.splice(match, 1);
            break;
          }
        }
        items.push({ type: "assistant", seq: event.seq, at: event.created_at, text: payload.text ?? "", agentId });
        break;
      }
      case "thinking":
        items.push({ type: "thinking", seq: event.seq, text: payload.text ?? "", agentId });
        break;
      case "turn_settled":
        break;
      case "session_note":
        if (payload.agent_message) {
          const message = payload.agent_message;
          items.push({ type: "agent_message", seq: event.seq, at: event.created_at, from: message.from, kind: message.type, summary: message.summary ?? null, text: message.text, agentId });
          break;
        }
        items.push({ type: "note", seq: event.seq, text: payload.text ?? "", interruptedBy: payload.interrupted_by });
        break;
      case "permission_request": {
        if (!payload.requestId) break;
        const approval: Extract<StreamItem, { type: "approval" }> = {
          type: "approval",
          seq: event.seq,
          requestId: payload.requestId,
          kind: payload.kind ?? "approval",
          tool: payload.name ?? "Tool",
          summary: payload.kind === "question" ? (payload.questions?.[0]?.question ?? "") : toolSummary(payload.input),
          input: payload.input,
          // A question saved without keys or choices still gets a card that works: the person can type an answer.
          questions: (payload.questions ?? []).map((q, index) => ({ ...q, key: q.key ?? `q${index}`, options: q.options ?? [], multiSelect: q.multiSelect === true, isOther: q.isOther ?? (q.options ?? []).length === 0, isSecret: q.isSecret === true })),
          plan: payload.plan ?? null,
          allowSession: payload.allowSession === true,
          permissionMode: payload.permissionMode ?? null,
          resolved: null,
        };
        items.push(approval);
        approvalsById.set(payload.requestId, approval);
        break;
      }
      case "permission_resolved": {
        const approval = payload.requestId ? approvalsById.get(payload.requestId) : undefined;
        if (approval) {
          approval.resolved = {
            reason: payload.reason ?? "decided",
            decision: payload.decision ?? null,
            byName: payload.by_name ?? null,
            at: event.created_at,
            answers: payload.answers ?? null,
            permissionMode: payload.permissionMode ?? null,
          };
        }
        break;
      }
      case "tool_use": {
        const tool: Extract<StreamItem, { type: "tool" }> = {
          type: "tool",
          seq: event.seq,
          name: payload.name ?? "Tool",
          summary: toolSummary(payload.input),
          input: payload.input,
          result: null,
          agentId,
        };
        items.push(tool);
        if (payload.tool_use_id) toolsById.set(payload.tool_use_id, tool);
        break;
      }
      case "tool_result": {
        const tool = payload.tool_use_id ? toolsById.get(payload.tool_use_id) : undefined;
        if (tool) {
          tool.result = { text: payload.content ?? "", isError: payload.is_error === true, truncated: payload.truncated === true };
          tool.delegated = delegatedFrom(tool.name, tool.result, tool.input);
        }
        break;
      }
    }
  }
  return scoped ? items : nestAgentRuns(items);
}

export type OpenApproval = Extract<StreamItem, { type: "approval" }>;

/** Requests that still wait for an answer. */
export function openApprovals(items: StreamItem[]): OpenApproval[] {
  return items.filter((item): item is OpenApproval => item.type === "approval" && item.resolved === null);
}

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The one line that replaces a request once it ends. */
export function approvalOutcome(approval: OpenApproval, hostName: string | null): string {
  const resolved = approval.resolved;
  if (!resolved) return "";
  const where = hostName ? `on ${hostName}` : "in the terminal";
  switch (resolved.reason) {
    case "decided":
      if (approval.kind === "question" && resolved.decision === "allow") return `Answered by ${resolved.byName ?? "a teammate"}, ${timeOf(resolved.at)}`;
      if (approval.kind === "plan") {
        const who = resolved.byName ?? "a teammate";
        if (resolved.decision === "deny") return `${who} asked for changes, ${timeOf(resolved.at)}`;
        const mode = resolved.permissionMode === "auto" ? ", auto mode" : resolved.permissionMode === "default" ? ", manual edits" : "";
        return `Approved by ${who}${mode}, ${timeOf(resolved.at)}`;
      }
      return `${resolved.decision === "deny" ? "Denied" : "Allowed"} by ${resolved.byName ?? "a teammate"}, ${timeOf(resolved.at)}`;
    case "answered_locally":
      return `Answered ${where}, ${timeOf(resolved.at)}`;
    case "expired":
      return `Expired, ${timeOf(resolved.at)}`;
    case "cancelled":
      return `Cancelled, ${timeOf(resolved.at)}`;
    default:
      return `Moved to the terminal, ${timeOf(resolved.at)}`;
  }
}

/** Whether the viewer wrote this human message. Prefers the author's user id, then the name, then session ownership. */
export function isMine(
  item: Extract<StreamItem, { type: "user" | "pending" }>,
  viewer: { id?: string; name: string; isOwner: boolean },
): boolean {
  if (item.type === "pending") return item.input.mine;
  if (item.authorUserId) return item.authorUserId === viewer.id;
  if (item.author) return item.author === viewer.name;
  return viewer.isOwner;
}
