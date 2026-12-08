import type { SupabaseClient } from "@supabase/supabase-js";
import { parseSnapshotRef, snapshotUsable } from "./session-sandbox";

/** What revive_ended_cloud_session answers. `not_ended` means the session is already sleeping or running. */
export type ReviveOutcome = "ok" | "not_ended" | "not_owner" | "not_resumable" | "busy";

const REVIVE_OUTCOMES: ReadonlySet<string> = new Set(["ok", "not_ended", "not_owner", "not_resumable", "busy"]);

/** The session fields that decide whether an ended cloud session can be resumed. */
export interface ResumableFields {
  session_type: string;
  execution_target: string;
  status: string;
  end_reason: string | null;
  deleted_at?: string | null;
  sandbox_volume?: unknown;
  sandbox_snapshot?: unknown;
}

/**
 * Whether an ended cloud session still has what a resume needs: its disk, or a snapshot of it that has not expired. A
 * cleared session continues in its next session instead. The database checks the same rule, under a lock, on resume.
 */
export function cloudSessionResumable(session: ResumableFields, now = new Date()): boolean {
  return (
    session.session_type === "interactive" &&
    session.execution_target === "sandbox" &&
    session.status === "ended" &&
    !session.deleted_at &&
    session.end_reason !== "cleared" &&
    (session.sandbox_volume != null || snapshotUsable(parseSnapshotRef(session.sandbox_snapshot), now))
  );
}

/** Puts the owner's ended cloud session back to sleep on its disk, so a normal wake starts its next run. */
export async function reviveCloudSession(
  client: SupabaseClient,
  input: { workspaceId: string; sessionId: string; userId: string },
): Promise<ReviveOutcome> {
  const { data, error } = await client.rpc("revive_ended_cloud_session", {
    p_session_id: input.sessionId,
    p_workspace_id: input.workspaceId,
    p_user_id: input.userId,
  });
  if (error) throw error;
  if (typeof data !== "string" || !REVIVE_OUTCOMES.has(data)) throw new Error(`revive_ended_cloud_session answered ${String(data)}`);
  return data as ReviveOutcome;
}

/**
 * The ids of the viewer's own ended cloud sessions that can be resumed. The disk ref is read here and never sent to a
 * client, so the payload carries only the flag.
 */
export async function resumableSessionIds(
  client: SupabaseClient,
  workspaceId: string,
  sessions: ReadonlyArray<{ id: string; owner_user_id: string; execution_target: string; status: string }>,
  viewerId: string,
): Promise<Set<string>> {
  const candidates = sessions.filter((s) => s.owner_user_id === viewerId && s.execution_target === "sandbox" && s.status === "ended").map((s) => s.id);
  if (candidates.length === 0) return new Set();
  const { data, error } = await client
    .from("sessions")
    .select("id, session_type, execution_target, status, end_reason, deleted_at, sandbox_volume, sandbox_snapshot")
    .eq("workspace_id", workspaceId)
    .in("id", candidates);
  if (error) throw error;
  const now = new Date();
  return new Set(((data ?? []) as Array<ResumableFields & { id: string }>).filter((row) => cloudSessionResumable(row, now)).map((row) => row.id));
}
