import type { SupabaseClient } from "@supabase/supabase-js";

const CLOSED_QUESTION_DAYS = 30;
const MAX_QUESTIONS = 100;
const CLOSING_EVENT_TYPES = ["question_answered", "question_settled", "question_retracted", "notification_not_mine"];

export interface QuestionRecord {
  notificationId: string;
  key: string | null;
  question: string;
  state: "open" | "done" | "not_mine" | "retracted";
  assignedTo: { personId: string; name: string | null };
  askedAt: string;
  answer: string | null;
  answeredBy: "person" | "evidence" | null;
  /** Why it was passed on or retracted. */
  reason: string | null;
  closedAt: string | null;
}

type Row = {
  id: string;
  key: string | null;
  body_text: string;
  state: QuestionRecord["state"];
  recipient_person_id: string;
  created_at: string;
  acted_at: string | null;
  payload: { answer?: string; answeredBy?: "person" | "evidence"; reason?: string } | null;
};

const COLUMNS = "id, key, body_text, state, recipient_person_id, created_at, acted_at, payload";

async function toRecords(client: SupabaseClient, workspaceId: string, rows: Row[]): Promise<QuestionRecord[]> {
  if (!rows.length) return [];
  const { data, error } = await client.from("people").select("id, display_name").eq("workspace_id", workspaceId).in("id", [...new Set(rows.map((row) => row.recipient_person_id))]);
  if (error) throw error;
  const names = new Map(((data ?? []) as Array<{ id: string; display_name: string }>).map((person) => [person.id, person.display_name]));
  return rows.map((row) => ({
    notificationId: row.id,
    key: row.key,
    question: row.body_text,
    state: row.state,
    assignedTo: { personId: row.recipient_person_id, name: names.get(row.recipient_person_id) ?? null },
    askedAt: row.created_at,
    answer: row.payload?.answer ?? null,
    answeredBy: row.payload?.answeredBy ?? null,
    reason: row.payload?.reason ?? null,
    closedAt: row.acted_at,
  }));
}

/** Questions by notification id. It checks no access: pass only ids from events the reader may see. */
export async function loadQuestions(client: SupabaseClient, workspaceId: string, ids: ReadonlyArray<string>): Promise<Map<string, QuestionRecord>> {
  if (!ids.length) return new Map();
  const { data, error } = await client.from("notifications").select(COLUMNS).eq("workspace_id", workspaceId).eq("type", "question").in("id", [...new Set(ids)]);
  if (error) throw error;
  const records = await toRecords(client, workspaceId, (data ?? []) as Row[]);
  return new Map(records.map((record) => [record.notificationId, record]));
}

/** Every open question in the workspace, newest first. It checks no access. */
export async function loadOpenQuestions(client: SupabaseClient, workspaceId: string): Promise<QuestionRecord[]> {
  const { data, error } = await client.from("notifications").select(COLUMNS).eq("workspace_id", workspaceId).eq("type", "question").eq("state", "open")
    .order("created_at", { ascending: false }).limit(MAX_QUESTIONS);
  if (error) throw error;
  return toRecords(client, workspaceId, (data ?? []) as Row[]);
}

/** The open questions a reader may see: their own, and those logged as shared. */
export async function openQuestionsFor(client: SupabaseClient, workspaceId: string, personId: string | null): Promise<QuestionRecord[]> {
  const open = await loadOpenQuestions(client, workspaceId);
  if (!open.length) return [];
  const { data, error } = await client.from("workspace_events").select("payload_json").eq("workspace_id", workspaceId).eq("event_type", "question_asked").eq("visibility", "shared")
    .in("payload_json->>notificationId", open.map((question) => question.notificationId));
  if (error) throw error;
  const shared = new Set(((data ?? []) as Array<{ payload_json: { notificationId?: string } }>).map((row) => row.payload_json.notificationId));
  return open.filter((question) => question.assignedTo.personId === personId || shared.has(question.notificationId));
}

/**
 * The questions a context update reads: every open one, so none is asked twice, and recently closed ones
 * whose closing event is shared. An answer given while questions were private stays private.
 */
export async function loadQuestionsForRun(client: SupabaseClient, workspaceId: string, now = new Date()): Promise<{ open: QuestionRecord[]; closed: QuestionRecord[] }> {
  const since = new Date(now.getTime() - CLOSED_QUESTION_DAYS * 86_400_000).toISOString();
  const { data, error } = await client.from("workspace_events").select("payload_json").eq("workspace_id", workspaceId).eq("visibility", "shared")
    .in("event_type", CLOSING_EVENT_TYPES).gte("occurred_at", since).order("occurred_at", { ascending: false }).limit(MAX_QUESTIONS);
  if (error) throw error;
  const ids = ((data ?? []) as Array<{ payload_json: { notificationId?: string } }>).flatMap((row) => row.payload_json.notificationId ?? []);
  const [open, closed] = await Promise.all([loadOpenQuestions(client, workspaceId), loadQuestions(client, workspaceId, ids)]);
  return { open, closed: [...closed.values()].filter((question) => question.state !== "open") };
}
