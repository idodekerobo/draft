import type { SupabaseClient } from "@supabase/supabase-js";
import { RunNotAllowedError } from "../routines/built-in/synthesis/check-run-allowed";
import { OccurrenceAlreadyDispatchedError } from "../routines/built-in/synthesis/prepare-run";
import { materializeSlackBatches } from "../connections/slack/materialize-batches";
import { runSlackBackfillDispatch } from "../connections/slack/backfill";
import { syncDriveConnection } from "../connections/google-drive/sync";
import { materializeRoomSourcesSafely } from "../rooms/source-items";
import { getPendingSynthesisSourceItemIds } from "../routines/built-in/synthesis/get-pending-source-items";
import { launchSynthesisRun } from "../routines/built-in/synthesis/orchestrate-run";
import { retryPlan } from "../routines/built-in/synthesis/handle-run-failure";
import { getLatestSynthesisRun } from "../routines/built-in/synthesis/latest-run";
import { lastSucceededSynthesisStart } from "../routines/built-in/synthesis/workflow";
import { countActivitySince } from "../events/count-activity-since";
import { launchSummarizationBatch } from "../routines/built-in/summarization/run-summarization-batch";
import { allowOncePer } from "../errors/throttle";
import { syncPeopleInBackground } from "../people/sync";
import type { SandboxDeploymentConfig } from "../metaharness/sandbox";
import type { ScheduledTaskRow } from "../types/tables";

// Injectable, defaulting to the real implementations, so tests can
// substitute fakes without mock.module's cross-file leakage.
export interface DispatchDependencies {
  materializeSlackBatches: typeof materializeSlackBatches;
  runSlackBackfillDispatch: typeof runSlackBackfillDispatch;
  syncDriveConnection: typeof syncDriveConnection;
  materializeRoomSources: typeof materializeRoomSourcesSafely;
  launchSynthesisRun: typeof launchSynthesisRun;
  getPendingSynthesisSourceItemIds: typeof getPendingSynthesisSourceItemIds;
  getLatestSynthesisRun: typeof getLatestSynthesisRun;
  /** How many events other than a context update's own happened since a time. */
  countActivitySince: typeof countActivitySince;
  /** When the last succeeded context update started. */
  lastSucceededSynthesisStart: typeof lastSucceededSynthesisStart;
  launchSummarizationBatch: typeof launchSummarizationBatch;
}

const defaultDependencies: DispatchDependencies = {
  materializeSlackBatches,
  runSlackBackfillDispatch,
  syncDriveConnection,
  materializeRoomSources: materializeRoomSourcesSafely,
  launchSynthesisRun,
  getPendingSynthesisSourceItemIds,
  getLatestSynthesisRun,
  countActivitySince,
  lastSucceededSynthesisStart,
  launchSummarizationBatch,
};

// No retry -- both handlers already re-run every interval_seconds, and both
// are cursor-based and idempotent, so a failed pass just gets picked up next
// tick with nothing lost.
async function dispatchIngestSource(
  task: ScheduledTaskRow,
  client: SupabaseClient,
  deps: DispatchDependencies,
): Promise<void> {
  if (!task.connection_id) {
    throw new Error(`ingest_source task ${task.id} has no connection_id`);
  }

  const { data: connectionData, error: connectionError } = await client
    .from("connections")
    .select("id, workspace_id, provider, status")
    .eq("id", task.connection_id)
    .eq("workspace_id", task.workspace_id)
    .single();
  if (connectionError) throw connectionError;
  const connection = connectionData as {
    id: string;
    workspace_id: string;
    provider: string;
    status: string;
  };

  // Disconnect can disable a schedule after this task was claimed; the write
  // RPCs remain the final backstop after this early stale-work check.
  if (connection.status !== "active" && connection.status !== "degraded") return;

  if (connection.provider === "slack") {
    await deps.materializeSlackBatches(connection, client);
  } else if (connection.provider === "google_drive") {
    await deps.syncDriveConnection(connection, client);
  } else {
    throw new Error(
      `ingest_source task ${task.id} references unsupported provider "${connection.provider}"`,
    );
  }
}

const PEOPLE_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Fast retries of a failed run belong to retryFailedSynthesisRuns; this slot
// only steps aside while a retry is waiting out its backoff.
async function dispatchSynthesizeWorkspace(
  task: ScheduledTaskRow,
  occurrenceAt: string,
  config: SandboxDeploymentConfig,
  client: SupabaseClient,
  deps: DispatchDependencies,
): Promise<void> {
  // People are refreshed on the synthesis schedule, at most once a day per workspace, so synthesis can name owners.
  if (allowOncePer(`people-sync:${task.workspace_id}`, PEOPLE_SYNC_INTERVAL_MS)) syncPeopleInBackground(client, task.workspace_id);

  const latestRun = await deps.getLatestSynthesisRun(client, task.workspace_id);
  if (latestRun?.status === "failed" && latestRun.completed_at) {
    const { nextRetryAt } = retryPlan(latestRun.attempt, new Date(latestRun.completed_at));
    if (nextRetryAt && nextRetryAt > new Date()) return;
  }

  await deps.materializeRoomSources(client, task.workspace_id);
  const sourceItemIds = await deps.getPendingSynthesisSourceItemIds(task.workspace_id, client);
  // A run costs money, so it starts only when something is new: a source, or activity by people or other agents.
  if (sourceItemIds.length === 0) {
    const since = await deps.lastSucceededSynthesisStart(client, task.workspace_id);
    if ((await deps.countActivitySince(client, task.workspace_id, since)) === 0) return;
  }

  try {
    await deps.launchSynthesisRun({
      workspaceId: task.workspace_id,
      triggerType: "schedule",
      sourceItemIds,
      scheduledTaskId: task.id,
      occurrenceAt,
      config,
      client,
    });
  } catch (error) {
    // launchSynthesisRun already logs a denial to `errors` -- don't double-log.
    if (error instanceof RunNotAllowedError) return;
    // Another dispatch already claimed this occurrence -- not a failure.
    if (error instanceof OccurrenceAlreadyDispatchedError) return;
    throw error;
  }
}

// No retry here either -- the backfill's own cursor_json checkpoint after
// every page (and its 429 backoff via next_eligible_attempt_at) already
// make a crash or a rate limit resumable from the next scheduled tick.
async function dispatchSlackBackfill(
  task: ScheduledTaskRow,
  client: SupabaseClient,
  deps: DispatchDependencies,
): Promise<void> {
  if (!task.connection_id) {
    throw new Error(`slack_backfill task ${task.id} has no connection_id`);
  }

  const { data, error } = await client
    .from("connections")
    .select("id, workspace_id, status, credential_id, config_json, cursor_json, workspaces!inner(organization_id)")
    .eq("id", task.connection_id)
    .eq("workspace_id", task.workspace_id)
    .eq("provider", "slack")
    .maybeSingle();
  if (error) throw error;
  if (!data) return;

  const row = data as unknown as {
    id: string;
    workspace_id: string;
    status: string;
    credential_id: string | null;
    config_json: Record<string, unknown> | null;
    cursor_json: Record<string, unknown> | null;
    workspaces: { organization_id: string } | { organization_id: string }[] | null;
  };
  if (row.status !== "active" && row.status !== "degraded") return;
  if (!row.credential_id) return;

  const organizationId = Array.isArray(row.workspaces)
    ? row.workspaces[0]?.organization_id
    : row.workspaces?.organization_id;
  if (!organizationId) return;

  await deps.runSlackBackfillDispatch(
    {
      id: row.id,
      workspace_id: row.workspace_id,
      organization_id: organizationId,
      credential_id: row.credential_id,
      config_json: row.config_json,
      cursor_json: row.cursor_json,
    },
    client,
  );
}

// No retry here either -- summarization sessions are individually leased
// (captured_sessions.summary_status/summary_lease_until), so a crash just
// leaves them for the next tick's claim to pick back up.
async function dispatchSummarizeSessions(
  task: ScheduledTaskRow,
  config: SandboxDeploymentConfig,
  client: SupabaseClient,
  deps: DispatchDependencies,
  occurrenceAt: string,
): Promise<void> {
  await deps.launchSummarizationBatch({
    workspaceId: task.workspace_id,
    schedule: { scheduledTaskId: task.id, occurrenceAt },
    config,
    client,
  });
}

export interface DispatchScheduledTaskOptions {
  task: ScheduledTaskRow;
  occurrenceAt: string;
  config: SandboxDeploymentConfig;
  client: SupabaseClient;
}

// Refetches the task fresh rather than trusting the tick's initial select,
// and returns that row so the tick can recompute next_due_at from it too.
export async function dispatchScheduledTask(
  options: DispatchScheduledTaskOptions,
  deps: DispatchDependencies = defaultDependencies,
): Promise<ScheduledTaskRow | null> {
  const { data: freshData, error: freshError } = await options.client
    .from("scheduled_tasks")
    .select("*")
    .eq("id", options.task.id)
    .eq("workspace_id", options.task.workspace_id)
    .maybeSingle();
  if (freshError) throw freshError;
  const fresh = freshData as ScheduledTaskRow | null;
  if (!fresh || !fresh.enabled || fresh.deleted_at) return fresh;

  if (fresh.task_type === "ingest_source") {
    await dispatchIngestSource(fresh, options.client, deps);
    return fresh;
  }
  if (fresh.task_type === "synthesize_workspace") {
    await dispatchSynthesizeWorkspace(fresh, options.occurrenceAt, options.config, options.client, deps);
    return fresh;
  }
  if (fresh.task_type === "summarize_sessions") {
    await dispatchSummarizeSessions(fresh, options.config, options.client, deps, options.occurrenceAt);
    return fresh;
  }
  if (fresh.task_type === "slack_backfill") {
    await dispatchSlackBackfill(fresh, options.client, deps);
    return fresh;
  }
  if (fresh.task_type === "agent_routine") {
    throw new Error("agent_routine is dispatched from the event inbox");
  }
  // rebuild_projection: no projection exists yet -- fail loud, don't silently succeed.
  throw new Error(`Unsupported scheduled task_type "${fresh.task_type}" for task ${fresh.id}`);
}
