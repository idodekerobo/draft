import type { SupabaseClient } from "@supabase/supabase-js";

export type NotificationState = "open" | "done" | "not_mine" | "retracted";
export type NotificationNeeds = "ack" | "answer" | "choose";

export type NotificationView = {
  id: string;
  type: string;
  subject: string;
  text: string;
  link: string | null;
  /** What the recipient must do, or null when nothing waits on them. */
  needs: NotificationNeeds | null;
  state: NotificationState;
  refType: string | null;
  refId: string | null;
  createdAt: string;
  actedAt: string | null;
  /** Question cards only: the key, the answer (from the payload), and who gave it. */
  key: string | null;
  answer: string | null;
  answeredBy: "person" | "evidence" | null;
};

type NotificationRow = {
  id: string;
  type: string;
  subject: string;
  body_text: string;
  link: string | null;
  needs: NotificationNeeds | null;
  state: NotificationState;
  ref_type: string | null;
  ref_id: string | null;
  created_at: string;
  acted_at: string | null;
  key?: string | null;
  payload?: { answer?: string; answeredBy?: "person" | "evidence" } | null;
};

export const NOTIFICATION_COLUMNS = "id, type, subject, body_text, link, needs, state, ref_type, ref_id, created_at, acted_at, key, payload";
const COLUMNS = NOTIFICATION_COLUMNS;

export const toNotificationView = (row: NotificationRow): NotificationView => ({
  id: row.id,
  type: row.type,
  subject: row.subject,
  text: row.body_text,
  link: row.link,
  needs: row.needs,
  state: row.state,
  refType: row.ref_type,
  refId: row.ref_id,
  createdAt: row.created_at,
  actedAt: row.acted_at,
  key: row.key ?? null,
  answer: row.payload?.answer ?? null,
  answeredBy: row.payload?.answeredBy ?? null,
});

/** The person a user is in a workspace, or null when they have no person row. */
export async function personIdForUser(client: SupabaseClient, workspaceId: string, userId: string): Promise<string | null> {
  const { data, error } = await client.from("people").select("id").eq("workspace_id", workspaceId).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  return (data as { id: string } | null)?.id ?? null;
}

/** The viewer's own notifications, newest first. Only the recipient reads a notification here. */
export async function listNotifications(
  client: SupabaseClient,
  workspaceId: string,
  userId: string,
  options: { needsAction?: boolean; state?: NotificationState; limit?: number } = {},
): Promise<NotificationView[]> {
  const personId = await personIdForUser(client, workspaceId, userId);
  if (!personId) return [];
  let query = client.from("notifications").select(COLUMNS).eq("workspace_id", workspaceId).eq("recipient_person_id", personId);
  if (options.needsAction !== undefined) query = options.needsAction ? query.not("needs", "is", null) : query.is("needs", null);
  if (options.state) query = query.eq("state", options.state);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(Math.min(options.limit ?? 50, 100));
  if (error) throw error;
  return ((data ?? []) as NotificationRow[]).map(toNotificationView);
}
