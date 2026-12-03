import type { SupabaseClient } from "@supabase/supabase-js";

/** Events that say a source arrived. Sources are counted on their own, so these do not count twice. */
const SOURCE_EVENT_TYPES = ["source_items_added"];
const PAGE = 500;

/**
 * How many workspace events happened since a time, leaving out the ones a context update caused itself, so a run
 * never takes its own output for news. With no time, every event counts.
 */
export async function countActivitySince(client: SupabaseClient, workspaceId: string, since: string | null): Promise<number> {
  let query = client
    .from("workspace_events")
    .select("id, agent_run_id")
    .eq("workspace_id", workspaceId)
    .not("event_type", "in", `(${SOURCE_EVENT_TYPES.join(",")})`)
    .limit(PAGE);
  if (since) query = query.gt("occurred_at", since);
  const { data, error } = await query;
  if (error) throw error;
  const events = (data ?? []) as Array<{ id: string; agent_run_id: string | null }>;
  const runIds = [...new Set(events.flatMap((event) => (event.agent_run_id ? [event.agent_run_id] : [])))];
  if (runIds.length === 0) return events.length;

  const { data: runData, error: runError } = await client.from("agent_runs").select("id, kind, parent_run_id").in("id", runIds);
  if (runError) throw runError;
  const runs = new Map(((runData ?? []) as Array<{ id: string; kind: string; parent_run_id: string | null }>).map((run) => [run.id, run]));
  const parentIds = [...new Set([...runs.values()].flatMap((run) => (run.kind === "step" && run.parent_run_id ? [run.parent_run_id] : [])))];
  const parentKinds = new Map<string, string>();
  if (parentIds.length > 0) {
    const { data: parentData, error: parentError } = await client.from("agent_runs").select("id, kind").in("id", parentIds);
    if (parentError) throw parentError;
    for (const parent of (parentData ?? []) as Array<{ id: string; kind: string }>) parentKinds.set(parent.id, parent.kind);
  }

  const bySynthesis = (runId: string | null): boolean => {
    const run = runId ? runs.get(runId) : undefined;
    if (!run) return false;
    return run.kind === "synthesis" || (run.kind === "step" && parentKinds.get(run.parent_run_id ?? "") === "synthesis");
  };
  return events.filter((event) => !bySynthesis(event.agent_run_id)).length;
}
