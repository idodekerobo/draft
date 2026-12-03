import type { SupabaseClient } from "@supabase/supabase-js";
import { canonicalDocumentsHash, sha256, type ContextDocuments } from "../../../metaharness/context/context-version-files";

export function docs(files: Record<string, string>): ContextDocuments {
  return Object.fromEntries(Object.entries(files).map(([path, content]) => [path, { content, sha256: sha256(content) }]));
}

interface FakeVersion {
  id: string;
  version_number: number;
  documents_json: ContextDocuments;
  content_hash: string;
  creation_reason: string;
  created_at: string;
}

/** An in-memory stand-in for the context tables. Its commit_context_write call swaps only if the expected version is current. */
export function createFakeContextDb(initial: Record<string, string> | null) {
  const versions = new Map<string, FakeVersion>();
  let pointer: string | null = null;
  let counter = 0;
  const rpcCalls: Array<Record<string, unknown>> = [];
  const toolCalls: Array<{ tool_name: string; status: string; agent_run_id: string }> = [];
  const agentRuns = new Map<string, Record<string, unknown>>();
  const hooks: { beforeCommit?: () => void } = {};
  const historyCalls: Array<Record<string, unknown>> = [];
  const historyByPath = new Map<string, Array<Record<string, unknown>>>();
  const logRows: Array<Record<string, unknown>> = [];
  const people = new Map<string, string>();

  const addVersion = (documents: ContextDocuments): string => {
    const id = `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
    versions.set(id, { id, version_number: counter, documents_json: documents, content_hash: canonicalDocumentsHash(documents), creation_reason: "seed", created_at: "2026-11-09T00:00:00.000Z" });
    pointer = id;
    return id;
  };
  if (initial) addVersion(docs(initial));

  const countQuery = (rows: () => unknown[]) => {
    const chain: Record<string, unknown> = {
      eq: () => chain,
      in: () => chain,
      then: (resolve: (value: unknown) => void) => resolve({ count: rows().length, error: null }),
    };
    return chain;
  };

  const client = {
    from: (table: string) => {
      if (table === "workspaces") {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { current_context_version_id: pointer, timezone: "UTC" }, error: null }) }) }) };
      }
      if (table === "workspace_context_versions") {
        return {
          select: () => ({
            in: async (_column: string, ids: string[]) => ({ data: ids.map((id) => versions.get(id)).filter(Boolean), error: null }),
            eq: (_column: string, id: string) => ({
              single: async () => ({ data: versions.get(id) ?? null, error: versions.has(id) ? null : new Error("not found") }),
              // The latest version of a workspace, as the context service asks for it.
              order: () => ({ limit: () => ({ maybeSingle: async () => ({ data: pointer ? versions.get(pointer)! : null, error: null }) }) }),
              // One version of the workspace, by id.
              ...{ eq: (_idColumn: string, versionId: string) => ({ maybeSingle: async () => ({ data: versions.get(versionId) ?? null, error: null }) }) },
            }),
          }),
        };
      }
      if (table === "agent_runs") {
        return {
          insert: async (row: Record<string, unknown>) => {
            agentRuns.set(row.id as string, { summary: null, ...row });
            return { error: null };
          },
          select: () => ({
            eq: (_column: string, id: string) => ({ maybeSingle: async () => ({ data: agentRuns.get(id) ?? null, error: null }) }),
            in: async (_column: string, ids: string[]) => ({ data: ids.map((id) => agentRuns.get(id)).filter(Boolean), error: null }),
          }),
        };
      }
      if (table === "people") {
        return { select: () => ({ in: async (_column: string, ids: string[]) => ({ data: ids.filter((id) => people.has(id)).map((id) => ({ id, display_name: people.get(id) })), error: null }) }) };
      }
      if (table === "context_log") {
        return {
          select: () => {
            const filters: Record<string, unknown> = {};
            const chain: Record<string, unknown> = {
              eq: (column: string, value: unknown) => { filters[column] = value; return chain; },
              maybeSingle: async () => ({ data: logRows.find((row) => row.id === filters.id) ?? null, error: null }),
              in: async (_column: string, ids: string[]) => ({ data: logRows.filter((row) => ids.includes(row.context_version_id as string) && (filters.path === undefined || row.path === filters.path)), error: null }),
            };
            return chain;
          },
        };
      }
      if (table === "agent_run_tool_calls") {
        return {
          select: () => countQuery(() => toolCalls.filter((call) => call.status === "conflict")),
          insert: async (row: { tool_name: string; status: string; agent_run_id: string }) => {
            toolCalls.push({ tool_name: row.tool_name, status: row.status, agent_run_id: row.agent_run_id });
            return { error: null };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "context_document_history") {
        historyCalls.push(args);
        return { data: (historyByPath.get(args.p_path as string) ?? []).slice(0, args.p_limit as number), error: null };
      }
      if (name === "search_context_log") {
        const query = String(args.p_query).toLowerCase();
        return { data: logRows.filter((row) => `${row.reason} ${row.removed_text} ${row.added_text}`.toLowerCase().includes(query)), error: null };
      }
      if (name !== "commit_context_write") throw new Error(`Unexpected rpc ${name}`);
      hooks.beforeCommit?.();
      hooks.beforeCommit = undefined;
      rpcCalls.push(args);
      if (args.p_expected_version_id !== pointer) return { data: { status: "stale", current_version_id: pointer }, error: null };
      const documents = args.p_documents_json as ContextDocuments;
      if (args.p_content_hash !== canonicalDocumentsHash(documents)) throw new Error("hash mismatch");
      const id = addVersion(documents);
      for (const change of (args.p_changes as Array<Record<string, unknown>>) ?? []) {
        logRows.push({ ...change, id: `10000000-0000-4000-8000-${String(logRows.length + 1).padStart(12, "0")}`, context_version_id: id, actor_kind: args.p_agent_run_id ? "agent" : "person", actor_person_id: null, agent_run_id: args.p_agent_run_id ?? null, created_at: "2026-11-09T00:00:00.000Z" });
      }
      return { data: { status: "committed", new_version_id: id, version_number: counter }, error: null };
    },
  };

  return {
    client: client as unknown as SupabaseClient,
    rpcCalls,
    toolCalls,
    hooks,
    agentRuns,
    pointer: () => pointer,
    /** What the history function answers for a path. Rows are in the function's own column names. */
    setHistory: (path: string, rows: Array<Record<string, unknown>>) => historyByPath.set(path, rows),
    historyCalls,
    logRows,
    people,
    /** The id of the version with this number. */
    versionId: (versionNumber: number) => [...versions.values()].find((version) => version.version_number === versionNumber)?.id ?? null,
    current: () => (pointer ? versions.get(pointer)!.documents_json : {}),
    /** Another writer lands a new version, as a routine would. */
    writeBehindTheScenes: (files: Record<string, string>) => addVersion({ ...(pointer ? versions.get(pointer)!.documents_json : {}), ...docs(files) }),
    versionCount: () => versions.size,
  };
}
