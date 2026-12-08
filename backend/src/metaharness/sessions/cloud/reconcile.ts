import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../../errors/record-error";
import type { SandboxProvider } from "../../sandbox/providers";
import { latestMachineId, parseVolumeRef } from "./session-sandbox";
import { type CloudSessionRef, wakeIfUndelivered } from "./undelivered-inputs";
import { storageSnapshotStore, type SnapshotStore } from "./snapshot-seed";

/** A start attempt of a session that has slept before gets this long, and a silent host this long is lost. */
export const RECONCILE_AFTER_MS = 10 * 60 * 1000;
/** A first start that has not got going this long after it began is ended. */
export const FIRST_START_TIMEOUT_MS = 3 * 60 * 1000;
const RECONCILE_BATCH = 50;
const STUCK_STATUSES = ["starting", "host_offline"];
export const HOST_LOST = "host_lost";
/** A snapshot with no session row is left alone for a day, since its upload may still be starting a session. */
export const SEED_ORPHAN_AFTER_MS = 24 * 60 * 60 * 1000;
const SEED_SWEEP_BATCH = 50;

export interface ReconcileCloudSessionsDeps {
  client: SupabaseClient;
  provider: SandboxProvider;
  /** Names the provider in a machine ref when the session row has no volume ref. */
  providerName: string;
  /** Starts a run of a session that sleeps with an undelivered input. */
  wake: (session: CloudSessionRef) => Promise<unknown>;
  /** Where the snapshot sweep deletes. Defaults to the client's storage. */
  snapshots?: SnapshotStore;
  now?: () => Date;
}

export interface ReconcileCloudSessionsResult {
  /** Stuck start attempts that were settled: the session slept, or it ended because it never ran. */
  startsRecovered: number;
  /** Deleted or cleared sessions whose sandbox volume was destroyed. */
  volumesDestroyed: number;
  /** Ended sessions whose machine was removed. Their volume is kept, so the owner can resume them. */
  machinesReleased: number;
  /** Snapshots of ended sessions, or of uploads that never started a session, that were deleted. */
  seedsRemoved: number;
  /** Repairs that stopped at a recorded failure. The sweep went on past each one. */
  failed: number;
}

type StuckOutcome = "slept" | "ended" | "skipped" | "failed";

interface StuckSessionRow {
  id: string;
  workspace_id: string;
  last_seen: string;
  sandbox_volume: unknown;
  attempt_started_at: string;
  wake_run_id: string | null;
}

interface AttemptRunRow {
  id: string;
  sandbox_machine_id: string | null;
}

interface LeakedSessionRow {
  id: string;
  workspace_id: string;
  sandbox_volume: unknown;
}

/**
 * Repairs what the other sweeps leave: a start attempt that never got going (see recoverStuckStarts), the volume of a
 * deleted or cleared session, the machine of any other ended session, and snapshots no session needs.
 */
export async function reconcileCloudSessions(deps: ReconcileCloudSessionsDeps): Promise<ReconcileCloudSessionsResult> {
  const starts = await recoverStuckStarts(deps);
  const volumes = await reconcileLeakedVolumes(deps);
  const machines = await releaseEndedMachines(deps);
  const seeds = await reconcileStaleSeeds(deps);
  return {
    startsRecovered: starts.recovered,
    volumesDestroyed: volumes.destroyed,
    machinesReleased: machines.released,
    seedsRemoved: seeds.removed,
    failed: starts.failed + volumes.failed + machines.failed + seeds.failed,
  };
}

/**
 * Deletes folder snapshots that no session needs: those of ended sessions, which a failed delete at the end left
 * behind, and those of uploads that never became a session. Bounded, so a backlog clears over several sweeps.
 */
async function reconcileStaleSeeds(deps: ReconcileCloudSessionsDeps): Promise<{ removed: number; failed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const { data, error } = await deps.client.rpc("list_stale_session_seeds", {
    p_orphan_before: new Date(now.getTime() - SEED_ORPHAN_AFTER_MS).toISOString(),
    p_limit: SEED_SWEEP_BATCH,
  });
  if (error) {
    await recordError({ client: deps.client, workspaceId: null, operation: "session", code: "seed_sweep_failed", message: "Listing the folder snapshots no session needs failed", error, allowUnattributed: true });
    return { removed: 0, failed: 1 };
  }
  const keys = ((data ?? []) as Array<{ object_name: string }>).map((row) => row.object_name);
  if (keys.length === 0) return { removed: 0, failed: 0 };

  try {
    await (deps.snapshots ?? storageSnapshotStore(deps.client)).remove(keys);
    return { removed: keys.length, failed: 0 };
  } catch (cause) {
    await recordError({ client: deps.client, workspaceId: null, operation: "session", code: "seed_sweep_remove_failed", message: "Deleting folder snapshots that no session needs failed", error: cause, detail: { count: keys.length }, allowUnattributed: true });
    return { removed: 0, failed: 1 };
  }
}

/**
 * Settles start attempts (a first start or a wake) that never got going. An attempt is timed from
 * sessions.attempt_started_at, never from the session's first start: 3 minutes for a session that never slept, 10 for
 * one that has. A machine that still runs is left to its host unless the host has been silent for 10 minutes. The
 * decision is made under the row lock (recover_stuck_cloud_start), which skips a session whose attempt changed.
 */
async function recoverStuckStarts(deps: ReconcileCloudSessionsDeps): Promise<{ recovered: number; failed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  // Routine sessions send no heartbeat, and the tick fails them on its own timeout.
  const { data, error } = await deps.client
    .from("sessions")
    .select("id, workspace_id, last_seen, sandbox_volume, attempt_started_at, wake_run_id")
    .eq("execution_target", "sandbox")
    .eq("session_type", "interactive")
    .is("deleted_at", null)
    .in("status", STUCK_STATUSES)
    .lt("attempt_started_at", new Date(now.getTime() - FIRST_START_TIMEOUT_MS).toISOString())
    .order("attempt_started_at", { ascending: true })
    .limit(RECONCILE_BATCH);
  if (error) throw error;

  let recovered = 0;
  let failed = 0;
  for (const session of (data ?? []) as StuckSessionRow[]) {
    let outcome: StuckOutcome;
    try {
      outcome = await recoverStuckStart(deps, session, now);
    } catch (error) {
      await recordError({ client: deps.client, workspaceId: session.workspace_id, sessionId: session.id, operation: "session", code: "start_recovery_failed", message: "Recovering a stuck cloud session start failed", error });
      outcome = "failed";
    }
    if (outcome === "slept" || outcome === "ended") recovered += 1;
    if (outcome === "failed") failed += 1;
  }
  return { recovered, failed };
}

async function recoverStuckStart(deps: ReconcileCloudSessionsDeps, session: StuckSessionRow, now: Date): Promise<StuckOutcome> {
  const { client, provider, providerName, wake } = deps;
  const ref: CloudSessionRef = { workspaceId: session.workspace_id, sessionId: session.id };

  const { data: history, error: historyError } = await client
    .from("agent_runs")
    .select("id")
    .eq("session_id", session.id)
    .not("sleep_committed_at", "is", null)
    .limit(1);
  if (historyError) throw historyError;
  const hasHistory = (history ?? []).length > 0;
  if (hasHistory && Date.parse(session.attempt_started_at) > now.getTime() - RECONCILE_AFTER_MS) return "skipped";

  // The run of this attempt, if it was created. A wake creates its run after its claim, so there may be none yet.
  const { data: runData, error: runError } = await client
    .from("agent_runs")
    .select("id, sandbox_machine_id")
    .eq("session_id", session.id)
    .eq("workspace_id", session.workspace_id)
    .gte("created_at", session.attempt_started_at)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (runError) throw runError;
  const run = runData as AttemptRunRow | null;

  const volume = parseVolumeRef(session.sandbox_volume);
  let state: "running" | "stopped" | "missing" = "missing";
  if (run?.sandbox_machine_id) {
    const machine = { provider: volume?.provider ?? providerName, machine: run.sandbox_machine_id, volume };
    try {
      state = await provider.status(machine);
      if (state === "running") {
        if (Date.parse(session.last_seen) > now.getTime() - RECONCILE_AFTER_MS) return "skipped";
        // Running, but its host has been silent too long. The machine goes; the volume stays.
        await provider.destroyMachine(machine);
      }
    } catch (error) {
      await recordError({ client, ...ref, agentRunId: run.id, operation: "execution", code: "host_status_failed", message: "Reading or removing the machine of a stuck cloud start failed", error });
      return "failed";
    }
  }

  const { data: outcome, error: recoverError } = await client.rpc("recover_stuck_cloud_start", {
    p_session_id: session.id,
    p_workspace_id: session.workspace_id,
    p_attempt_started_at: session.attempt_started_at,
    p_wake_run_id: session.wake_run_id,
    p_first_start_timeout: `${FIRST_START_TIMEOUT_MS / 1000} seconds`,
    p_wake_timeout: `${RECONCILE_AFTER_MS / 1000} seconds`,
    p_detail: `The sandbox machine was ${state} while its start attempt was stuck`,
  });
  if (recoverError) {
    await recordError({ client, ...ref, agentRunId: run?.id ?? null, operation: "session", code: "start_recovery_failed", message: "Settling a stuck cloud session start failed", error: recoverError });
    return "failed";
  }
  if (outcome === "ended") {
    await recordError({ client, ...ref, agentRunId: run?.id ?? null, operation: "session", code: "cloud_start_timed_out", message: "A cloud session never started, so it was ended", detail: { machine_state: state } });
    return "ended";
  }
  if (outcome !== "slept") return "skipped";

  await recordError({ client, ...ref, agentRunId: run?.id ?? null, operation: "session", code: "cloud_wake_timed_out", message: "A cloud session's host was lost, so it was put back to sleep", detail: { machine_state: state } });
  try {
    await wakeIfUndelivered(client, ref, wake);
  } catch (error) {
    await recordError({ client, ...ref, operation: "session", code: "host_wake_failed", message: "Waking a recovered cloud session for its undelivered input failed", error });
  }
  return "slept";
}

/** Only a deleted or cleared session loses its volume here. Any other ended session keeps it, so its owner can resume it. */
async function reconcileLeakedVolumes(deps: ReconcileCloudSessionsDeps): Promise<{ destroyed: number; failed: number }> {
  const { data, error } = await deps.client
    .from("sessions")
    .select("id, workspace_id, sandbox_volume")
    .eq("execution_target", "sandbox")
    .eq("status", "ended")
    .not("sandbox_volume", "is", null)
    .or("deleted_at.not.is.null,end_reason.eq.cleared")
    .limit(RECONCILE_BATCH);
  if (error) throw error;

  let destroyed = 0;
  let failed = 0;
  for (const session of (data ?? []) as LeakedSessionRow[]) {
    let outcome: "destroyed" | "failed";
    try {
      outcome = await destroyLeakedVolume(deps, session);
    } catch (error) {
      await recordError({ client: deps.client, workspaceId: session.workspace_id, sessionId: session.id, operation: "session", code: "leaked_volume_failed", message: "Destroying the volume of an ended cloud session failed", error });
      outcome = "failed";
    }
    if (outcome === "destroyed") destroyed += 1;
    else failed += 1;
  }
  return { destroyed, failed };
}

async function destroyLeakedVolume(deps: ReconcileCloudSessionsDeps, session: LeakedSessionRow): Promise<"destroyed" | "failed"> {
  const { client, provider } = deps;
  const ref: CloudSessionRef = { workspaceId: session.workspace_id, sessionId: session.id };

  const volume = parseVolumeRef(session.sandbox_volume);
  if (!volume) {
    await recordError({ client, ...ref, operation: "session", code: "sandbox_volume_invalid", message: "An ended cloud session has no valid sandbox volume ref, so its volume was not destroyed" });
    return "failed";
  }

  let machine: string | null;
  try {
    machine = await latestMachineId(client, session.id);
  } catch (error) {
    await recordError({ client, ...ref, operation: "session", code: "leaked_machine_lookup_failed", message: "Reading the sandbox machine of an ended cloud session failed", error });
    return "failed";
  }

  try {
    // Destroy deletes only the volume when no machine is on record.
    await provider.destroy({ provider: volume.provider, machine: machine ?? "", volume });
  } catch (error) {
    await recordError({ client, ...ref, operation: "execution", code: "sandbox_destroy_failed", message: "Destroying the sandbox of an ended cloud session failed", error, detail: { volume_id: volume.id } });
    return "failed";
  }

  const { error: clearError } = await client
    .from("sessions")
    .update({ sandbox_volume: null, sandbox_machine_released_at: new Date().toISOString() })
    .eq("id", session.id)
    .eq("workspace_id", session.workspace_id)
    .eq("status", "ended");
  if (clearError) {
    await recordError({ client, ...ref, operation: "session", code: "leaked_volume_clear_failed", message: "Clearing the volume ref of an ended cloud session failed", error: clearError, detail: { volume_id: volume.id } });
    return "failed";
  }
  return "destroyed";
}

/**
 * Removes the machine of an ended session and keeps its volume. A released session is marked, so the next sweep skips
 * it and already-clean rows never fill the batch. A revive clears the mark.
 */
async function releaseEndedMachines(deps: ReconcileCloudSessionsDeps): Promise<{ released: number; failed: number }> {
  const { data, error } = await deps.client
    .from("sessions")
    .select("id, workspace_id, sandbox_volume")
    .eq("execution_target", "sandbox")
    .eq("status", "ended")
    .is("deleted_at", null)
    .or("end_reason.is.null,end_reason.neq.cleared")
    .not("sandbox_volume", "is", null)
    .is("sandbox_machine_released_at", null)
    .limit(RECONCILE_BATCH);
  if (error) throw error;

  let released = 0;
  let failed = 0;
  for (const session of (data ?? []) as LeakedSessionRow[]) {
    if (await releaseEndedMachine(deps, session)) released += 1;
    else failed += 1;
  }
  return { released, failed };
}

async function releaseEndedMachine(deps: ReconcileCloudSessionsDeps, session: LeakedSessionRow): Promise<boolean> {
  const { client, provider } = deps;
  const ref: CloudSessionRef = { workspaceId: session.workspace_id, sessionId: session.id };
  const fail = async (operation: "session" | "execution", code: string, message: string, error?: unknown) => {
    await recordError({ client, ...ref, operation, code, message, error });
    return false;
  };

  const volume = parseVolumeRef(session.sandbox_volume);
  if (!volume) return fail("session", "sandbox_volume_invalid", "An ended cloud session has no valid sandbox volume ref, so its machine was not released");

  try {
    const machine = await latestMachineId(client, session.id);
    const sandbox = { provider: volume.provider, machine: machine ?? "", volume };
    if (machine && (await provider.status(sandbox)) !== "missing") await provider.destroyMachine(sandbox);
  } catch (error) {
    return fail("execution", "machine_release_failed", "Removing the machine of an ended cloud session failed", error);
  }

  const { error: markError } = await client
    .from("sessions")
    .update({ sandbox_machine_released_at: new Date().toISOString() })
    .eq("id", session.id)
    .eq("workspace_id", session.workspace_id)
    .eq("status", "ended");
  if (markError) return fail("session", "machine_release_mark_failed", "Marking the machine of an ended cloud session as removed failed", markError);
  return true;
}
