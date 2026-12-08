import type { SupabaseClient } from "@supabase/supabase-js";
import type { ConditionInput } from "draft-core/session-condition";

/** How many of a session's open messages a viewer sees at once. */
export const VIEWER_INPUT_LIMIT = 20;

/** A session's messages in the given states that nobody dismissed. The app and the session tools read them the same way. */
export function viewerMessageInputs(client: SupabaseClient, workspaceId: string, sessionId: string, states: readonly string[], columns: string, newestFirst = false) {
  return client
    .from("session_inputs")
    .select(columns)
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .eq("kind", "message")
    .in("state", [...states])
    .is("dismissed_at", null)
    .order("created_at", { ascending: !newestFirst })
    .limit(VIEWER_INPUT_LIMIT);
}

/** The latest messages of the session that were not delivered, each marked mine when the viewer sent it. */
export async function listUndeliveredInputs(client: SupabaseClient, workspaceId: string, sessionId: string, viewerUserId: string): Promise<ConditionInput[]> {
  const { data, error } = await viewerMessageInputs(client, workspaceId, sessionId, ["failed"], "id, state, reason, created_at, author_user_id", true);
  if (error) throw error;
  return ((data ?? []) as unknown as Array<ConditionInput & { author_user_id: string }>).map(({ author_user_id, ...input }) => ({ ...input, mine: author_user_id === viewerUserId }));
}
