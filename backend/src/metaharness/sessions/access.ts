import type { SupabaseClient } from "@supabase/supabase-js";
import { ControlRefusal, type ControlCaller } from "./types";

export interface SessionAccessRow {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  is_home: boolean;
  session_type: string;
  status: string;
  execution_target: string;
  harness: string;
  title: string | null;
  parent_session_id: string | null;
  agent_name: string | null;
  /** The team it joined under its parent. Null for a solo session. */
  team_name: string | null;
  task_summary: string | null;
  open_approval_count: number;
  last_seq: number;
  started_at: string;
  last_event_at: string | null;
  waking: boolean;
  end_reason: string | null;
  folder_name: string | null;
}

const COLUMNS = "id, workspace_id, owner_user_id, is_home, session_type, status, execution_target, harness, title, parent_session_id, agent_name, team_name, task_summary, open_approval_count, last_seq, started_at, last_event_at, waking, end_reason, folder_name";

/** A session of the workspace that is not deleted. Null when there is none. */
export async function loadSession(client: SupabaseClient, workspaceId: string, sessionId: string): Promise<SessionAccessRow | null> {
  const { data, error } = await client.from("sessions").select(COLUMNS).eq("id", sessionId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle();
  if (error) throw error;
  return (data as SessionAccessRow | null) ?? null;
}

/** Another person's Home answers as a session that does not exist, so a teammate cannot tell it is there. */
const hiddenHome = (session: SessionAccessRow, userId: string) => session.is_home && session.owner_user_id !== userId;

/** What anyone in the team may see: every session but another person's Home. */
export function assertCanRead(caller: ControlCaller, session: SessionAccessRow | null): SessionAccessRow {
  if (!session || hiddenHome(session, caller.userId)) throw new ControlRefusal("session_not_found", "No such session.");
  return session;
}

/** An agent may act only on sessions its owner owns. */
export function assertOwnSession(caller: ControlCaller, session: SessionAccessRow | null): SessionAccessRow {
  const readable = assertCanRead(caller, session);
  if (readable.owner_user_id !== caller.userId) throw new ControlRefusal("not_session_owner", "That session belongs to someone else.");
  return readable;
}

/** The rule the app's routes apply to a person who sends or stops: any teammate, except into another person's Home. */
export function assertPersonCanSend(caller: ControlCaller, session: SessionAccessRow | null): SessionAccessRow {
  return assertCanRead(caller, session);
}

/** The session an actor may send to or stop: an agent's own, a person's any readable one. */
export function assertCanControl(caller: ControlCaller, session: SessionAccessRow | null): SessionAccessRow {
  return caller.actor === "agent" ? assertOwnSession(caller, session) : assertPersonCanSend(caller, session);
}

/** Whether the viewer may read the parent, so its title can be shown. Otherwise the child says it was started by Draft. */
export async function canReadParent(client: SupabaseClient, workspaceId: string, viewerUserId: string, parentId: string): Promise<SessionAccessRow | null> {
  const parent = await loadSession(client, workspaceId, parentId);
  return parent && !hiddenHome(parent, viewerUserId) ? parent : null;
}
