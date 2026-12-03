import type { SupabaseClient } from "@supabase/supabase-js";

/** One version in which a document changed. */
export interface DocumentChange {
  versionId: string;
  versionNumber: number;
  createdAt: string;
  creationReason: string;
  agentRunId: string | null;
  summary: string;
  /** From the context log. Absent for a version from before the log. */
  log?: ContextLogEntry;
}

/** Who made a logged change: a person by name, or the agent run that made it. */
export interface ContextLogActor { kind: "person" | "agent" | "system"; name: string | null; runKind: string | null; runId: string | null }

/** What the context log keeps about one document in one version. */
export interface ContextLogEntry {
  id: string;
  type: string;
  by: ContextLogActor;
  reason: string;
  removed: string;
  added: string;
  /** True when removed or added was cut to the preview length. Read the full entry with its id. */
  truncated: boolean;
  wordsBefore: number;
  wordsAfter: number;
}

/** How much of a removed or added text a history read returns. The log keeps all of it. */
export const LOG_PREVIEW_CHARS = 2_000;

interface ContextLogRow {
  id: string;
  context_version_id: string;
  path: string;
  type: string;
  actor_kind: "person" | "agent" | "system";
  actor_person_id: string | null;
  agent_run_id: string | null;
  reason: string;
  removed_text: string;
  added_text: string;
  words_before: number;
  words_after: number;
}

/** When a document last changed, and which version did it. */
export interface DocumentLastChange extends DocumentChange {
  path: string;
}

/** How many of the newest versions the history functions read. Older changes are out of reach by design. */
export const CONTEXT_HISTORY_SCAN = 300;

interface HistoryRow {
  version_id: string;
  version_number: number | string;
  created_at: string;
  creation_reason: string;
  agent_run_id: string | null;
  summary: string;
}

const toChange = (row: HistoryRow): DocumentChange => ({
  versionId: row.version_id,
  versionNumber: Number(row.version_number),
  createdAt: row.created_at,
  creationReason: row.creation_reason,
  agentRunId: row.agent_run_id,
  summary: row.summary,
});

const preview = (text: string, full: boolean): string => (full || text.length <= LOG_PREVIEW_CHARS ? text : text.slice(0, LOG_PREVIEW_CHARS));

async function logEntries(client: SupabaseClient, rows: ContextLogRow[], full = false): Promise<ContextLogEntry[]> {
  const personIds = [...new Set(rows.map((row) => row.actor_person_id).filter((id): id is string => id !== null))];
  const runIds = [...new Set(rows.map((row) => row.agent_run_id).filter((id): id is string => id !== null))];
  const names = new Map<string, string>();
  const runKinds = new Map<string, string>();
  if (personIds.length > 0) {
    const { data, error } = await client.from("people").select("id, display_name").in("id", personIds);
    if (error) throw new Error(error.message);
    for (const person of (data ?? []) as Array<{ id: string; display_name: string }>) names.set(person.id, person.display_name);
  }
  if (runIds.length > 0) {
    const { data, error } = await client.from("agent_runs").select("id, kind").in("id", runIds);
    if (error) throw new Error(error.message);
    for (const run of (data ?? []) as Array<{ id: string; kind: string }>) runKinds.set(run.id, run.kind);
  }
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    by: {
      kind: row.actor_kind,
      name: row.actor_person_id ? (names.get(row.actor_person_id) ?? null) : null,
      runKind: row.agent_run_id ? (runKinds.get(row.agent_run_id) ?? null) : null,
      runId: row.agent_run_id,
    },
    reason: row.reason,
    removed: preview(row.removed_text, full),
    added: preview(row.added_text, full),
    truncated: !full && (row.removed_text.length > LOG_PREVIEW_CHARS || row.added_text.length > LOG_PREVIEW_CHARS),
    wordsBefore: row.words_before,
    wordsAfter: row.words_after,
  }));
}

/** The versions that changed one document, newest first, each with its context log entry when it has one. */
export async function documentHistory(client: SupabaseClient, workspaceId: string, path: string, limit: number): Promise<DocumentChange[]> {
  const { data, error } = await client.rpc("context_document_history", { p_workspace_id: workspaceId, p_path: path, p_limit: limit, p_scan: CONTEXT_HISTORY_SCAN });
  if (error) throw new Error(error.message);
  const changes = ((data ?? []) as HistoryRow[]).map(toChange);
  if (changes.length === 0) return changes;

  const { data: logged, error: logError } = await client
    .from("context_log").select("*").eq("workspace_id", workspaceId).eq("path", path).in("context_version_id", changes.map((change) => change.versionId));
  if (logError) throw new Error(logError.message);
  const rows = (logged ?? []) as ContextLogRow[];
  const entries = await logEntries(client, rows);
  const byVersion = new Map(rows.map((row, index) => [row.context_version_id, entries[index]!]));
  return changes.map((change) => (byVersion.has(change.versionId) ? { ...change, log: byVersion.get(change.versionId) } : change));
}

/** One log entry with its removed and added text in full, or null when there is none. */
export async function getContextLogEntry(client: SupabaseClient, workspaceId: string, id: string): Promise<(ContextLogEntry & { path: string; versionId: string }) | null> {
  const { data, error } = await client.from("context_log").select("*").eq("workspace_id", workspaceId).eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as ContextLogRow;
  const [entry] = await logEntries(client, [row], true);
  return { ...entry!, path: row.path, versionId: row.context_version_id };
}

export interface ContextLogMatch extends ContextLogEntry { path: string; versionNumber: number; versionId: string; at: string }

/** Log entries across documents whose reason, removed text or added text match the query, newest first. */
export async function searchContextLog(client: SupabaseClient, workspaceId: string, query: string, limit: number): Promise<ContextLogMatch[]> {
  const { data, error } = await client.rpc("search_context_log", { p_workspace_id: workspaceId, p_query: query, p_limit: limit });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Array<ContextLogRow & { created_at: string }>;
  if (rows.length === 0) return [];
  const { data: versions, error: versionError } = await client
    .from("workspace_context_versions").select("id, version_number").in("id", [...new Set(rows.map((row) => row.context_version_id))]);
  if (versionError) throw new Error(versionError.message);
  const numbers = new Map(((versions ?? []) as Array<{ id: string; version_number: number | string }>).map((version) => [version.id, Number(version.version_number)]));
  const entries = await logEntries(client, rows);
  return rows.map((row, index) => ({ ...entries[index]!, path: row.path, versionId: row.context_version_id, versionNumber: numbers.get(row.context_version_id) ?? 0, at: row.created_at }));
}

/**
 * The last change of every document of the latest version, by path. A document with no entry did not change in the
 * versions that were read.
 */
export async function documentsLastChanged(client: SupabaseClient, workspaceId: string): Promise<Map<string, DocumentLastChange>> {
  const { data, error } = await client.rpc("context_documents_last_changed", { p_workspace_id: workspaceId, p_scan: CONTEXT_HISTORY_SCAN });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Array<HistoryRow & { path: string }>;
  return new Map(rows.map((row) => [row.path, { path: row.path, ...toChange({ ...row, summary: row.summary ?? "" }) }]));
}
