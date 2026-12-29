import type { SupabaseClient } from "@supabase/supabase-js";
import { cloudToolsetFor, type HarnessId } from "draft-core/harnesses";
import { SANDBOX_RUN_DIRECTORY, sandboxComputer } from "draft-core/run-spec";
import { SYNTHESIS_PERMISSIONS, type AnyDraftToolPermission } from "draft-core/tools";
import { currentDocumentPaths } from "../../workflow/context-documents";
import { stepFiles } from "../../workflow/step-files";
import type { StepOutputs, WorkflowKind } from "../../workflow/types";
import type { AgentRunRow } from "../../../types/tables";
import { failSynthesisRun } from "./handle-run-failure";
import { loadValidatedRunBundle, PILOT_RUN_BUNDLE_LIMITS } from "./load-run-bundle";
import { loadSourceItemsByIds } from "./load-source-items";
import { isStablePath, MAX_LISTED_SOURCES, renderStepPrompt } from "./steps/render";
import type { DimensionHint } from "./types";

const UNIQUE_VIOLATION = "23505";

/** What gather answers when there is nothing to do. The steps after it have no work then. */
export const NOTHING_NEW = "NOTHING NEW";

/** What the synthesis run keeps on its own row, next to its steps, to plan them. */
export interface SynthesisPlanExtras {
  sourceItemIds?: string[];
  dimensions?: DimensionHint[];
  /** Start of the window of new material: when the last succeeded run started. Null when there was none. */
  since?: string | null;
}

const extrasOf = (parent: { result_json: unknown }): SynthesisPlanExtras => (parent.result_json ?? {}) as SynthesisPlanExtras;

/** The text a step run answered, or "" when its answer has none. */
const textOf = (result: unknown): string => (typeof (result as { text?: unknown } | null)?.text === "string" ? (result as { text: string }).text : "");

const answersOf = (outputs: StepOutputs, key: string): string[] => (outputs[key] ?? []).map((entry) => textOf(entry.result).trim()).filter(Boolean);

/** True when gather ran and found nothing. */
export const gatherFoundNothing = (outputs: StepOutputs): boolean => {
  const answers = answersOf(outputs, "gather");
  return answers.length > 0 && answers.every((answer) => answer.toUpperCase() === NOTHING_NEW);
};

/**
 * What a synthesis run may use at most: the fixed list, plus code and Slack reads when the workspace has those
 * connected. Gmail and private items are never included.
 */
export async function synthesisPermissions(client: SupabaseClient, workspaceId: string): Promise<ReadonlyArray<AnyDraftToolPermission>> {
  const { data, error } = await client.from("connections").select("provider").eq("workspace_id", workspaceId).in("provider", ["github", "slack"]).in("status", ["active", "degraded"]);
  if (error) throw error;
  const connected = new Set(((data ?? []) as Array<{ provider: string }>).map((row) => row.provider));
  const permissions: AnyDraftToolPermission[] = [...SYNTHESIS_PERMISSIONS];
  if (connected.has("github")) permissions.push({ tool: "github.credential", limits: { repos: "connected", access: "read" } });
  if (connected.has("slack")) permissions.push({ tool: "connections.list", provider: "slack" }, { tool: "connections.read", provider: "slack" });
  return permissions;
}

/** When the last succeeded synthesis run started, or null. New material is whatever came after. */
export async function lastSucceededSynthesisStart(client: SupabaseClient, workspaceId: string): Promise<string | null> {
  const { data, error } = await client
    .from("agent_runs")
    .select("started_at, created_at")
    .eq("workspace_id", workspaceId)
    .eq("kind", "synthesis")
    .eq("status", "succeeded")
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  const row = ((data ?? []) as Array<{ started_at: string | null; created_at: string }>)[0];
  return row ? (row.started_at ?? row.created_at) : null;
}

async function prepareStepRun(ctx: Parameters<WorkflowKind["prepareRun"]>[0]): Promise<{ bundle: Awaited<ReturnType<typeof loadValidatedRunBundle>>; prompt: string }> {
  const { client, parent, step, run, outputs } = ctx;
  const bundle = await loadValidatedRunBundle({ runId: run.id, runKinds: ["step"], extraFiles: stepFiles(outputs), client, limits: PILOT_RUN_BUNDLE_LIMITS });
  const extras = extrasOf(parent);
  const ids = extras.sourceItemIds ?? [];
  const visibility = step.key === "gather" && ids.length > MAX_LISTED_SOURCES
    ? await loadSourceItemsByIds<{ id: string; visibility: string }>(client, parent.workspace_id, ids, "id, visibility")
    : new Map<string, { visibility: string }>();
  const prompt = renderStepPrompt(
    {
      key: step.key,
      prompt: step.prompt,
      permissions: step.permissions ?? [],
      inputsFrom: step.inputsFrom,
      since: extras.since ?? null,
      documentPath: run.step_item?.type === "document" ? String(run.step_item.path ?? "") : undefined,
      sourceItemIds: ids,
      hiddenSourceItemIds: new Set(ids.filter((id) => visibility.get(id)?.visibility === "private")),
      dimensions: extras.dimensions,
    },
    { bundle, now: new Date() },
  );
  return { bundle, prompt };
}

/** The sources the run was started for become the parent's own membership, so they are not offered again. */
async function consumeSources(client: SupabaseClient, parent: AgentRunRow): Promise<void> {
  const ids = extrasOf(parent).sourceItemIds ?? [];
  if (ids.length === 0) return;
  const items = await loadSourceItemsByIds<{ id: string; external_version: string; content_hash: string | null; content_markdown: string | null }>(
    client, parent.workspace_id, ids, "id, external_version, content_hash, content_markdown",
  );
  // The order given is the order read: oldest first, so a channel's history reads in time.
  const rows = ids.flatMap((id) => {
    const item = items.get(id);
    return item?.content_hash && item.content_markdown !== null ? [{ id, version: item.external_version, contentHash: item.content_hash }] : [];
  });
  if (rows.length === 0) return;
  const { error } = await client.from("agent_run_source_items").insert(rows.map((row, position) => ({
    workspace_id: parent.workspace_id, agent_run_id: parent.id, source_item_id: row.id, position, source_item_version: row.version, content_hash: row.contentHash,
  })));
  // Another caller finishing the same run got here first. It has the rows; this one carries on to the final update.
  if (error && (error as { code?: string }).code !== UNIQUE_VIOLATION) throw error;
}

/** Reads of sources the run's agents tried through `sources.read`: how many worked and how many did not. */
async function sourceReadsOf(client: SupabaseClient, runIds: ReadonlyArray<string>): Promise<{ ok: number; rejected: number }> {
  const { data, error } = await client.from("agent_run_tool_calls").select("status").in("agent_run_id", runIds).eq("tool_name", "sources.read");
  if (error) throw error;
  const statuses = ((data ?? []) as Array<{ status: string }>).map((row) => row.status);
  const ok = statuses.filter((status) => status === "ok").length;
  return { ok, rejected: statuses.length - ok };
}

const SUMMARY_MAX_CHARS = 300;

/** One line for the run: the first line of what the last step wrote, or a plain sentence when nothing changed. */
function summaryOf(outputs: StepOutputs, changed: boolean): string {
  if (gatherFoundNothing(outputs)) return "No new source material or activity.";
  const answer = [...answersOf(outputs, "memory"), ...answersOf(outputs, "organize")][0];
  const line = answer?.split("\n").map((text) => text.trim()).find(Boolean);
  if (changed && line) return line.length > SUMMARY_MAX_CHARS ? `${line.slice(0, SUMMARY_MAX_CHARS - 1)}…` : line;
  return changed ? "Updated the context." : "Checked every document; nothing needed to change.";
}

/** The synthesis run's steps: gather, reconcile, organize and memory. */
export const synthesisWorkflow: WorkflowKind = {
  kind: "synthesis",
  routinePermissions: async ({ client, parent }) => synthesisPermissions(client, parent.workspace_id),
  environment: async ({ parent }) => ({ toolset: cloudToolsetFor(parent.harness as HarnessId), computer: sandboxComputer("restricted", SANDBOX_RUN_DIRECTORY), model: parent.model }),

  async plan({ client, parent, step, outputs }) {
    if (step.key === "gather") return [{ item: { key: "gather", type: "none" as const } }];
    // Gather found nothing, so no step after it has work.
    if (gatherFoundNothing(outputs)) return [];
    if (step.key === "reconcile" && step.fanOut.over === "context_documents") {
      const stable = (await currentDocumentPaths(client, parent.workspace_id)).filter(isStablePath);
      return stable.map((path) => ({ item: { key: `doc:${path}`, type: "document" as const, path } }));
    }
    return [{ item: { key: step.key, type: "none" as const } }];
  },

  prepareRun: prepareStepRun,

  async finish({ client, parent, outputs, runs }) {
    const runIds = [parent.id, ...runs.map((run) => run.id)];
    // What counts is what landed in the database, not what an agent says. Every step run writes under its own run id.
    const { data, error } = await client
      .from("workspace_context_versions")
      .select("content_hash, version_number")
      .in("agent_run_id", runIds)
      .order("version_number", { ascending: false });
    if (error) throw error;
    const landed = (data ?? []) as Array<{ content_hash: string; version_number: number }>;

    // An agent that could not read its sources has nothing to base a "no change" on. Failing lets the run retry.
    const reads = await sourceReadsOf(client, runIds);
    if (reads.rejected > 0 && reads.ok === 0) {
      await failSynthesisRun({ client, runId: parent.id, failureCode: "sources_unreadable", operation: "execution", reason: "The agent could not read any of its sources, so nothing was synthesized" });
      return;
    }

    await consumeSources(client, parent);
    const { error: rpcError } = await client.rpc("finalize_synthesis_run", {
      p_run_id: parent.id,
      p_outcome: landed.length > 0 ? "changed" : "no_change",
      p_summary: summaryOf(outputs, landed.length > 0),
      p_result_hash: landed[0]?.content_hash ?? null,
      p_needs_input_json: null,
    });
    if (rpcError) throw rpcError;
  },

  async fail({ client, parent, code, reason, detail }) {
    return failSynthesisRun({ client, runId: parent.id, failureCode: code, operation: "execution", reason, detail });
  },
};
