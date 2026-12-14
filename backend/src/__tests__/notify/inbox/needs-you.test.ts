import { expect, test } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dismissGetStarted, getNeedsYou, readGetStarted } from "../../../notify/inbox/needs-you";

// The service client bypasses row security, so getNeedsYou is the only thing that keeps another person's Home
// session out of the list. Every table answers with canned rows; the query chain is not modelled.
function fakeClient(tables: Record<string, unknown[]>): SupabaseClient {
  const builder = (table: string): unknown => {
    const chain: Record<string, unknown> = {};
    const self = new Proxy(chain, {
      get(_target, key) {
        if (key === "then") return (resolve: (value: unknown) => void) => resolve({ data: tables[table] ?? [], error: null });
        if (key === "maybeSingle" || key === "single") return async () => ({ data: null, error: null });
        return () => self;
      },
    });
    return self;
  };
  return { from: builder } as unknown as SupabaseClient;
}

const session = (id: string, owner: string, isHome: boolean) => ({
  id, title: id, open_approval_count: 1, last_event_at: null, started_at: "2026-11-25T10:00:00Z", owner_user_id: owner, is_home: isHome,
});

test("another person's Home approval never appears; mine and team sessions do", async () => {
  const client = fakeClient({ sessions: [session("their-home", "u-other", true), session("my-home", "u-me", true), session("team", "u-other", false)] });
  const result = await getNeedsYou(client, "ws-1", "u-me");
  const approvals = result.rows.filter((row) => row.kind === "approval").map((row) => row.id).sort();
  expect(approvals).toEqual(["my-home", "team"]);
});

// A fake that answers each table with canned rows and keeps get_started like the merge function does: an existing key wins.
function checklistClient(opts: { state?: Record<string, string>; connections?: Array<{ provider: string }>; routines?: unknown[] }) {
  let state = { ...(opts.state ?? {}) };
  const rows = (table: string, filters: Record<string, unknown>) => {
    if (table === "connections") return (opts.connections ?? []).filter((row) => (filters.in as string[] | undefined)?.includes(row.provider));
    if (table === "scheduled_tasks") return opts.routines ?? [];
    return [];
  };
  const client = {
    rpc: async (_name: string, args: { p_patch: Record<string, string> }) => { state = { ...args.p_patch, ...state }; return { data: state, error: null }; },
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const chain: Record<string, unknown> = {};
      const self = new Proxy(chain, {
        get(_target, key) {
          if (key === "then") return (resolve: (value: unknown) => void) => resolve({ data: rows(table, filters), error: null });
          if (key === "maybeSingle") return async () => ({ data: table === "users" ? { get_started: state } : null, error: null });
          if (key === "in") return (_column: string, values: string[]) => { if (!filters.in || values.includes("gmail") || values.includes("fireflies")) filters.in = values; return self; };
          return () => self;
        },
      });
      return self;
    },
  };
  return { client: client as unknown as SupabaseClient, saved: () => state };
}

test("checklist: a step that was done stays done after the routine is gone", async () => {
  const { client } = checklistClient({ state: { routine_at: "2026-12-01T00:00:00Z" } });
  const result = await readGetStarted(client, "ws-1", "u-me");
  expect(result).toEqual({ routine: true, meetingSource: false, knowledge: false, complete: false });
});

test("checklist: Gmail or Drive finishes the knowledge step and all three steps stamp completed_at once", async () => {
  const { client, saved } = checklistClient({ state: { routine_at: "2026-12-01T00:00:00Z", source_at: "2026-12-01T00:00:00Z" }, connections: [{ provider: "google_drive" }] });
  const result = await readGetStarted(client, "ws-1", "u-me");
  expect(result).toEqual({ routine: true, meetingSource: true, knowledge: true, complete: true });
  expect(saved().routine_at).toBe("2026-12-01T00:00:00Z");
  expect(saved().completed_at).toBeDefined();
});

test("checklist: it hides a day after it was finished", async () => {
  const done = { routine_at: "2026-12-01T00:00:00Z", source_at: "2026-12-01T00:00:00Z", knowledge_at: "2026-12-01T00:00:00Z" };
  const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
  const recent = new Date(Date.now() - 23 * 3_600_000).toISOString();
  expect(await readGetStarted(checklistClient({ state: { ...done, completed_at: old } }).client, "ws-1", "u-me")).toBeNull();
  expect((await readGetStarted(checklistClient({ state: { ...done, completed_at: recent } }).client, "ws-1", "u-me"))?.complete).toBe(true);
});

test("checklist: dismissing hides it for good and repeating it keeps the first time", async () => {
  const { client, saved } = checklistClient({});
  await dismissGetStarted(client, "u-me");
  const first = saved().dismissed_at;
  await dismissGetStarted(client, "u-me");
  expect(saved().dismissed_at).toBe(first);
  expect(await readGetStarted(client, "ws-1", "u-me")).toBeNull();
});

test("checklist: a hidden one reads only the user", async () => {
  const { client } = checklistClient({ state: { dismissed_at: "2026-12-01T00:00:00Z" } });
  const from = client.from.bind(client);
  const tables: string[] = [];
  client.from = ((table: string) => { tables.push(table); return from(table); }) as typeof client.from;
  expect(await readGetStarted(client, "ws-1", "u-me")).toBeNull();
  expect(tables).toEqual(["users"]);
});
