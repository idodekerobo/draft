import type { SupabaseClient } from "@supabase/supabase-js";
import type { StartCloudSessionDeps } from "./cloud/start";

/** Who asks. An agent acts only on its owner's sessions; a person in the app keeps the team's rules. */
export interface ControlCaller {
  actor: "person" | "agent";
  workspaceId: string;
  userId: string;
  /** The Draft run behind the call, as the edge proved it. */
  requestingRun: { id: string; sessionId: string | null } | null;
  /** The Draft session the call comes from, as the edge proved it. */
  sessionId: string | null;
}

export type RefusalCode =
  | "session_not_found"
  | "not_session_owner"
  | "not_supported"
  | "unknown_harness"
  | "too_deep"
  | "too_many_children"
  | "outside_limits"
  | "watch_unavailable"
  | "input_not_found"
  | "session_ended"
  | "routine_read_only"
  | "queue_full"
  | "claude_not_connected"
  | "start_failed"
  | "invalid_start"
  | "invalid_name"
  | "name_taken"
  | "name_ambiguous"
  | "name_unavailable"
  | "rate_limited"
  | "no_open_request"
  | "request_ambiguous"
  | "needs_person"
  | "invalid_answer"
  | "already_answered"
  | "request_closed";

/** A call that ran and was answered no. The code is stable and the message is for the agent. */
export class ControlRefusal extends Error {
  constructor(readonly code: RefusalCode | string, message?: string) {
    super(message ?? code);
    this.name = "ControlRefusal";
  }
}

export interface ControlDeps {
  client: SupabaseClient;
  /** Read when a cloud session starts or wakes, so a missing sandbox setting fails that call and not startup. */
  startDeps: () => StartCloudSessionDeps;
  appUrl: () => string;
  newId?: () => string;
  /** Wakes Home for a saved input. Defaults to the runtime's own. */
  wakeHome?: (sessionId: string) => Promise<void>;
}

export interface StartResult {
  session_id: string;
  name: string | null;
  input_id: string;
  watch_id: string | null;
  status: string;
  url: string;
  last_reply_url: string | null;
  existing: boolean;
}

export interface SendResult {
  input_id: string;
  watch_id: string | null;
  state: string;
  woke: "host" | "cloud_boot" | "home" | "offline" | "ended";
}

export interface InspectInput {
  sessionId: string;
  /** The reply to read, by the seq of its message. Defaults to the session's latest reply. */
  replySeq?: number;
  /** Characters of the reply to skip. */
  replyOffset?: number;
  /** Most characters of the reply to return. */
  replyLimit?: number;
}

export interface InspectResult {
  session_id: string;
  name: string | null;
  title: string | null;
  status: string;
  /** What the status means to a person, the same label and detail the app shows. */
  condition: { key: string; label: string; detail: string | null };
  /** The latest messages that were not delivered, newest first, each with the line its sender sees. */
  undelivered: Array<{ input_id: string; mine: boolean; line: string }>;
  harness: string;
  turn: "running" | "idle";
  open_approvals: number;
  /** One page of the reply: the first REPLY_PAGE_CHARS characters unless reply_offset or reply_limit say otherwise. */
  last_reply: string | null;
  last_reply_seq: number | null;
  last_reply_total_chars: number | null;
  /** Where the next page of the reply starts, or null when last_reply reaches the end. Pass it as reply_offset. */
  last_reply_next_offset: number | null;
  last_turn_outcome: "completed" | "interrupted" | "failed" | null;
  children: Array<{ session_id: string; name: string | null; title: string | null; status: string }>;
  /** Sessions started by the same parent, so a session can see who its teammates are. */
  siblings: Array<{ session_id: string; name: string | null; title: string | null; status: string; doing: string | null }>;
  parent: { id: string; name: string | null; title: string | null } | { started_by: "Draft" } | null;
  url: string;
  last_reply_url: string | null;
}

export interface InterruptResult {
  stopped: string[];
  skipped: Array<{ session_id: string; reason: string }>;
  watches_cancelled: number;
}

export interface WatchResult {
  watch_id: string;
  target_input_id: string;
}

export interface AnswerResult {
  answered: true;
  request_id: string;
  answers: Record<string, string | string[]> | null;
}
