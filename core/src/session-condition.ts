import { harnessLabel } from "./harnesses";
import type { InputBlockReason, InputFailReason, LiveSession } from "./live-sessions";

/**
 * What a session's state means to a person. Web, desktop, the CLI and MCP all read it from here, so a session never shows
 * one state in the app and another in a terminal.
 */

export type ConditionKey = "starting" | "waking" | "live" | "idle" | "waiting" | "host_offline" | "sleeping" | "ended" | "start_failed";

export interface DisplayStatus {
  key: ConditionKey;
  label: string;
}

/** The session fields the condition reads. A missing optional field falls back to the plain label for the status. */
export type ConditionSession = Pick<LiveSession, "status" | "started_at"> &
  Partial<Pick<LiveSession, "last_event_at" | "execution_target" | "waking" | "open_approval_count" | "end_reason" | "folder_name" | "last_seq">>;

/** The input fields the condition reads. */
export interface ConditionInput {
  id: string;
  state: string;
  reason?: string | null;
  created_at: string;
  mine?: boolean;
}

/**
 * Why messages wait for the host, or false when it can take them. A computer's owner must bring a local host back.
 * A cloud host comes back on its own: it is starting, waking, or restarting after it went offline.
 */
export type HostWait = false | "local" | "cloud" | "cloud_starting" | "cloud_waking";

export interface CloudStartNotice {
  tone: "progress" | "error";
  title: string;
  detail: string;
}

export interface SessionCondition extends DisplayStatus {
  /** A sentence that explains the state, such as why the session could not start. Null when the label says enough. */
  detail: string | null;
  hostWait: HostWait;
  /** Messages that failed, newest first, each with the line its sender sees. */
  undelivered: Array<{ inputId: string; mine: boolean; line: string }>;
}

export const IDLE_AFTER_MS = 60 * 60_000;

const STATUSES: Record<ConditionKey, DisplayStatus> = {
  starting: { key: "starting", label: "Starting" },
  waking: { key: "waking", label: "Waking up" },
  live: { key: "live", label: "Live" },
  idle: { key: "idle", label: "Idle" },
  waiting: { key: "waiting", label: "Waiting for approval" },
  host_offline: { key: "host_offline", label: "Host offline" },
  sleeping: { key: "sleeping", label: "Sleeping" },
  ended: { key: "ended", label: "Ended" },
  start_failed: { key: "start_failed", label: "Could not start" },
};

/** End reasons of a cloud session that never got going. Older rows may carry any of them. */
const START_FAILURES: Record<string, string> = {
  seed_failed: "The repository could not be copied in. Check the branch name and that Draft's GitHub app can reach the repository.",
  start_failed: "The machine could not be set up.",
  launch_failed: "Claude Code could not start in the machine.",
  host_failed: "The machine stopped while it was starting.",
};

const isSandbox = (session: Pick<ConditionSession, "execution_target">) => session.execution_target === "sandbox";

/** A cloud session in `starting` is waking when a wake claimed it. The server keeps `waking` true only while it starts. */
const isWaking = (session: ConditionSession) => session.waking === true;

/** A cloud session that ended before it ever ran. One that ran and later ended at a start says only "Ended". */
function startFailure(session: ConditionSession): string | null {
  if (!isSandbox(session) || session.status !== "ended" || !session.end_reason) return null;
  if ((session.last_seq ?? 0) > 0) return null;
  return START_FAILURES[session.end_reason] ?? null;
}

/**
 * The one status a person sees. Host offline and sleeping win over Waiting for approval, which wins over the stored
 * state, because neither an offline host nor a sleeping session can answer. Idle is not stored: a live session with no event for an hour.
 */
export function displayStatus(session: ConditionSession, now: number): DisplayStatus {
  if (session.status === "ended") return startFailure(session) ? STATUSES.start_failed : STATUSES.ended;
  if (session.status === "host_offline") return isSandbox(session) ? { key: "host_offline", label: "Restarting" } : STATUSES.host_offline;
  if (session.status === "sleeping") return STATUSES.sleeping;
  if ((session.open_approval_count ?? 0) > 0) return STATUSES.waiting;
  if (session.status === "starting") return isSandbox(session) && isWaking(session) ? STATUSES.waking : STATUSES.starting;
  const lastActive = Date.parse(session.last_event_at ?? session.started_at);
  return now - lastActive > IDLE_AFTER_MS ? STATUSES.idle : STATUSES.live;
}

/** Why messages wait for the host right now, if they do. */
export function hostWaitOf(session: ConditionSession): HostWait {
  const cloud = isSandbox(session);
  if (session.status === "host_offline") return cloud ? "cloud" : "local";
  if (cloud && session.status === "starting") return isWaking(session) ? "cloud_waking" : "cloud_starting";
  return false;
}

/** What to show while a cloud session's machine starts or wakes, or why it never started. Null for anything else. */
export function cloudStartNotice(session: ConditionSession): CloudStartNotice | null {
  if (!isSandbox(session)) return null;
  if (session.status === "starting") {
    if (isWaking(session)) return { tone: "progress", title: "Waking this session", detail: "Its machine is starting again with your files as you left them. Messages send when it is ready." };
    const what = session.folder_name ? `copying in ${session.folder_name}` : "getting ready";
    return { tone: "progress", title: "Starting Draft Cloud", detail: `Setting up a machine and ${what}. This usually takes under a minute. Your message sends when it is ready.` };
  }
  const failure = startFailure(session);
  if (failure) return { tone: "error", title: "This session could not start", detail: `${failure} Start a new session to try again.` };
  return null;
}

/** "Claude" for Claude Code, "Codex" for Codex. */
export const shortName = (harness: string) => harnessLabel(harness).split(" ")[0]!;

const BLOCKED: Partial<Record<InputBlockReason, string>> = {
  permission_prompt: "is waiting for an approval",
  question_prompt: "is waiting for an answer",
  dialog: "is waiting on a prompt",
};

const FAILED: Partial<Record<InputFailReason, string>> = {
  session_ended: "the session ended",
  session_cleared: "the conversation was cleared",
  pane_unavailable: "the session was not reachable",
  mode_failed: "the requested mode could not be applied",
  attachment_failed: "a file could not be downloaded to the computer",
  wake_failed: "the session could not wake",
};

/** True when a queued message waits for a reason a person can act on, not just for the host to pick it up. */
export function isBlocked(input: Pick<ConditionInput, "state" | "reason">, hostWait: HostWait = false): boolean {
  if (input.state !== "queued") return false;
  return hostWait !== false || input.reason === "composer_busy" || BLOCKED[input.reason as InputBlockReason] !== undefined;
}

/** Text to show the sender of an unfinished message. */
export function inputStatusLine(input: Pick<ConditionInput, "state" | "reason" | "created_at">, ownerName: string, now = Date.now(), hostWait: HostWait = false, harness = "claude"): string {
  switch (input.state) {
    case "queued": {
      if (hostWait === "cloud") return "Queued, restarting Draft Cloud";
      if (hostWait === "cloud_starting") return "Queued, starting Draft Cloud";
      if (hostWait === "cloud_waking") return "Queued, waking the session";
      if (hostWait) return `Queued, ${ownerName}'s computer is offline`;
      if (input.reason === "turn_running") return `Queued, ${shortName(harness)} is working`;
      if (input.reason === "composer_busy") return harness === "claude" ? `Queued, ${ownerName} is typing in the terminal` : `Queued, ${shortName(harness)} is working`;
      const blocked = BLOCKED[input.reason as InputBlockReason];
      if (blocked) return `Queued, ${shortName(harness)} ${blocked}`;
      const minutes = Math.floor((now - Date.parse(input.created_at)) / 60_000);
      return minutes >= 1 ? `Queued ${minutes} min` : `Queued, waiting for ${shortName(harness)}`;
    }
    case "sending":
    case "delivering":
      return "Sending…";
    case "uncertain":
      return "May not have been delivered.";
    case "failed":
      return `Not delivered: ${FAILED[input.reason as InputFailReason] ?? "something went wrong"}`;
    default:
      return input.state;
  }
}

/** The session's state, the sentence that explains it, and the messages that failed. */
export function sessionCondition(session: ConditionSession, inputs: readonly ConditionInput[], now: number): SessionCondition {
  const status = displayStatus(session, now);
  const notice = cloudStartNotice(session);
  const undelivered = inputs
    .filter((input) => input.state === "failed")
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .map((input) => ({ inputId: input.id, mine: input.mine ?? false, line: inputStatusLine(input, "", now) }));
  return { ...status, detail: notice?.detail ?? null, hostWait: hostWaitOf(session), undelivered };
}
