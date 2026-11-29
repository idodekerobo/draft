import type { SupabaseClient } from "@supabase/supabase-js";
import { validateSessionMessage } from "draft-core/live-sessions";
import type { SessionInputRow, SessionRow } from "../../../../types/tables";

export type QueuedSessionMessage = SessionInputRow & {
  session_status: SessionRow["status"];
  execution_target: SessionRow["execution_target"];
};

const REFUSALS = new Set(["session_not_found", "session_ended", "routine_read_only", "queue_full", "queue_too_large", "input_request_conflict"]);

export async function enqueueSessionMessage(client: SupabaseClient, workspaceId: string, sessionId: string, userId: string, text: string, inputId?: string, attachmentIds: string[] = []): Promise<QueuedSessionMessage> {
  const checked = validateSessionMessage(text, undefined, attachmentIds.length > 0);
  if (!checked.ok) throw new Error(checked.error);
  const existing = async (): Promise<QueuedSessionMessage | null> => {
    if (!inputId) return null;
    const { data, error } = await client.from("session_inputs").select("*").eq("id", inputId).maybeSingle<SessionInputRow>();
    if (error) throw new Error("input_lookup_failed");
    if (data && (data.session_id !== sessionId || data.workspace_id !== workspaceId || data.author_user_id !== userId || data.kind !== "message" || data.payload.text !== checked.text)) throw new Error("input_request_conflict");
    if (!data) return null;
    const { data: session, error: sessionError } = await client.from("sessions").select("status, execution_target").eq("id", sessionId).eq("workspace_id", workspaceId).maybeSingle<Pick<SessionRow, "status" | "execution_target">>();
    if (sessionError || !session) throw new Error("input_lookup_failed");
    return { ...data, session_status: session.status, execution_target: session.execution_target };
  };
  const { data, error } = await client.rpc("create_session_input_with_id", {
    p_session_id: sessionId, p_workspace_id: workspaceId, p_author_user_id: userId,
    p_author_name: null, p_kind: "message", p_payload: attachmentIds.length > 0 ? { text: checked.text, attachment_ids: attachmentIds } : { text: checked.text }, p_client_input_id: inputId ?? null,
  });
  if (error) {
    if (REFUSALS.has(error.message)) throw new Error(error.message);
    // The insert may have committed even when its response was lost.
    const winner = await existing();
    if (winner) return winner;
    throw new Error(error.message);
  }
  return data as QueuedSessionMessage;
}
