import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, any>;

/** An in-memory `personal_memory_documents` table and `sessions` table, with the query calls the personal store makes. */
export function createFakePersonalDb(sessions: Record<string, { is_home: boolean; owner_user_id: string }> = {}) {
  const rows: Row[] = [];
  const hooks: { beforeUpdate?: () => void } = {};
  const matches = (row: Row, filters: Array<(row: Row) => boolean>) => filters.every((f) => f(row));
  const without = (row: Row, columns: string) => {
    if (columns.includes("content") && !columns.split(",").every((c) => c.trim() === "content_hash" || c.trim() === "path")) return { ...row };
    const { content: _content, ...rest } = row;
    return rest;
  };

  const select = (columns: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let order: string[] = [];
    const run = () => {
      let out = rows.filter((row) => matches(row, filters));
      for (const key of [...order].reverse()) out = [...out].sort((a, b) => (a[key] ?? "￿") < (b[key] ?? "￿") ? -1 : (a[key] ?? "￿") > (b[key] ?? "￿") ? 1 : 0);
      return out.map((row) => without(row, columns));
    };
    const chain: Record<string, any> = {
      eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), chain),
      in: (column: string, values: unknown[]) => (filters.push((row) => values.includes(row[column])), chain),
      order: (column: string) => (order.push(column), chain),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (value: unknown) => void) => resolve({ data: run(), error: null }),
    };
    return chain;
  };

  const client = {
    from: (table: string) => {
      if (table === "sessions") {
        return { select: () => ({ eq: (_c: string, id: string) => ({ maybeSingle: async () => ({ data: sessions[id] ?? null, error: null }) }) }) };
      }
      return {
        select,
        insert: async (row: Row) => {
          if (rows.some((r) => r.workspace_id === row.workspace_id && r.user_id === row.user_id && r.path === row.path)) {
            return { error: { code: "23505" } };
          }
          rows.push({ ...row, created_at: row.updated_at });
          return { error: null };
        },
        upsert: async (row: Row) => {
          const at = rows.findIndex((r) => r.workspace_id === row.workspace_id && r.user_id === row.user_id && r.path === row.path);
          if (at >= 0) rows[at] = { ...rows[at], ...row };
          else rows.push({ ...row, created_at: row.updated_at });
          return { error: null };
        },
        update: (patch: Row) => {
          const filters: Array<(row: Row) => boolean> = [];
          const chain: Record<string, any> = {
            match: (keys: Row) => (Object.entries(keys).forEach(([k, v]) => filters.push((row) => row[k] === v)), chain),
            eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), chain),
            select: async () => {
              hooks.beforeUpdate?.();
              const hit = rows.filter((row) => matches(row, filters));
              hit.forEach((row) => Object.assign(row, patch));
              return { data: hit.map((row) => ({ path: row.path })), error: null };
            },
          };
          return chain;
        },
        delete: () => {
          const filters: Array<(row: Row) => boolean> = [];
          const chain: Record<string, any> = {
            eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), chain),
            in: (column: string, values: unknown[]) => (filters.push((row) => values.includes(row[column])), chain),
            select: async () => {
              const hit = rows.filter((row) => matches(row, filters));
              hit.forEach((row) => rows.splice(rows.indexOf(row), 1));
              return { data: hit.map((row) => ({ path: row.path })), error: null };
            },
          };
          return chain;
        },
      };
    },
  } as unknown as SupabaseClient;

  return { client, rows, hooks };
}
