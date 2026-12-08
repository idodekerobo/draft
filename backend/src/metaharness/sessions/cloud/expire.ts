import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../../errors/record-error";
import type { SandboxProvider, SnapshotRef } from "../../sandbox/providers";
import { latestMachineId, parseSnapshotRef, parseVolumeRef } from "./session-sandbox";
import { type SnapshotStore } from "./snapshot-seed";

/** A cloud session with no event for this long loses its live volume. A snapshot of it is kept, so it can still resume. */
export const CLOUD_SESSION_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000;
/** A snapshot takes about 30 seconds, so a sweep takes a few sessions and the next sweep goes on. */
const EXPIRY_BATCH = 10;

export interface ExpireIdleCloudSessionsDeps {
  client: SupabaseClient;
  provider: SandboxProvider;
  /** Kept for callers that pass one. A seed now stays until its snapshot expires, and the seed sweep deletes it. */
  snapshots?: SnapshotStore;
  now?: () => Date;
  newId?: () => string;
}

export interface ExpireIdleCloudSessionsResult {
  expired: number;
  /** The session woke, was resumed or changed before it could be claimed. */
  skipped: number;
  failed: number;
}

type Outcome = keyof ExpireIdleCloudSessionsResult;

interface ActivityRow {
  sandbox_snapshot: unknown;
  last_event_at: string | null;
  ended_at: string | null;
  started_at: string | null;
}

/** A saved snapshot older than the session's last activity misses later work, so a new one is taken. */
function reusableSnapshot(row: ActivityRow): SnapshotRef | null {
  const snapshot = parseSnapshotRef(row.sandbox_snapshot);
  const activity = row.last_event_at ?? row.ended_at ?? row.started_at;
  if (!snapshot || !activity) return null;
  return Date.parse(snapshot.createdAt) > Date.parse(activity) ? snapshot : null;
}

interface ExpiringSessionRow {
  id: string;
  workspace_id: string;
  status: string;
  sandbox_volume: unknown;
  sandbox_snapshot: unknown;
}

/**
 * Moves the disk of each cloud session idle past the expiry window from a live volume to a snapshot: sleeping sessions
 * end as expired, and ended ones keep their reason. A provider that cannot snapshot deletes the volume, as before.
 * A failure is recorded against its session, its volume is kept, and the next sweep goes on from what was saved.
 */
export async function expireIdleCloudSessions(deps: ExpireIdleCloudSessionsDeps): Promise<ExpireIdleCloudSessionsResult> {
  const now = deps.now ?? (() => new Date());
  const cutoff = new Date(now().getTime() - CLOUD_SESSION_EXPIRY_MS).toISOString();
  const { data, error } = await deps.client.rpc("list_expiring_cloud_sessions", { p_cutoff: cutoff, p_limit: EXPIRY_BATCH });
  if (error) throw error;

  const result: ExpireIdleCloudSessionsResult = { expired: 0, skipped: 0, failed: 0 };
  for (const session of (data ?? []) as ExpiringSessionRow[]) {
    let outcome: Outcome;
    try {
      outcome = await expireSession(deps, session, cutoff);
    } catch (cause) {
      await recordError({ client: deps.client, workspaceId: session.workspace_id, sessionId: session.id, operation: "session", code: "session_expire_failed", message: "Expiring an idle cloud session failed", error: cause });
      outcome = "failed";
    }
    result[outcome] += 1;
  }
  return result;
}

async function expireSession(deps: ExpireIdleCloudSessionsDeps, session: ExpiringSessionRow, cutoff: string): Promise<Outcome> {
  const { client, provider } = deps;
  const fail = async (operation: "session" | "execution", code: string, message: string, error?: unknown, detail: Record<string, unknown> = {}): Promise<Outcome> => {
    await recordError({ client, workspaceId: session.workspace_id, sessionId: session.id, operation, code, message, error, detail });
    return "failed";
  };

  const volume = parseVolumeRef(session.sandbox_volume);
  if (!volume) return fail("session", "sandbox_volume_invalid", "An idle cloud session has no valid sandbox volume, so it was not expired");

  // Claimed first, so a wake or a resume that wins keeps its volume, and one that loses finds the session ended.
  const opId = (deps.newId ?? randomUUID)();
  const { data: claimed, error: claimError } = await client.rpc("claim_cloud_session_snapshot", {
    p_session_id: session.id,
    p_workspace_id: session.workspace_id,
    p_cutoff: cutoff,
    p_op_id: opId,
  });
  if (claimError) return fail("session", "session_expire_failed", "Claiming an idle cloud session for expiry failed", claimError);
  if (claimed !== true) return "skipped";

  // sandbox_op_at stays as the time of this failed try, so the list waits before it picks the session again.
  const release = async () => {
    const { error } = await client.from("sessions").update({ sandbox_op_id: null }).eq("id", session.id).eq("sandbox_op_id", opId);
    if (error) await recordError({ client, workspaceId: session.workspace_id, sessionId: session.id, operation: "session", code: "sandbox_op_release_failed", message: "Releasing the disk lock of a cloud session failed", error });
  };
  const failAndRelease = async (...args: Parameters<typeof fail>): Promise<Outcome> => {
    await fail(...args);
    await release();
    return "failed";
  };

  // No machine may write to the volume while it is copied. The volume stays.
  try {
    const machine = await latestMachineId(client, session.id);
    if (machine) await provider.destroyMachine({ provider: volume.provider, machine, volume });
  } catch (cause) {
    return failAndRelease("execution", "expiry_machine_remove_failed", "Removing the machine of an idle cloud session failed", cause);
  }

  if (!provider.snapshotVolume) {
    try {
      await provider.destroy({ provider: volume.provider, machine: "", volume });
    } catch (cause) {
      return failAndRelease("execution", "sandbox_destroy_failed", "Destroying the sandbox of an expired cloud session failed", cause, { volume_id: volume.id });
    }
    return clearVolume(deps, session, opId, fail);
  }

  // A snapshot saved by an earlier sweep that then failed is reused, only when nothing ran on the disk since.
  const { data: fresh, error: readError } = await client
    .from("sessions")
    .select("sandbox_snapshot, last_event_at, ended_at, started_at")
    .eq("id", session.id)
    .eq("sandbox_op_id", opId)
    .maybeSingle<ActivityRow>();
  if (readError || !fresh) {
    return failAndRelease("session", "session_expire_failed", "Reading an idle cloud session after its claim failed", readError ?? new Error("The disk lock was lost"));
  }
  let snapshot: SnapshotRef | null = reusableSnapshot(fresh);
  if (!snapshot) {
    try {
      snapshot = await provider.snapshotVolume(volume);
    } catch (cause) {
      return failAndRelease("execution", "volume_snapshot_failed", "Saving a snapshot of an idle cloud session's volume failed", cause, { volume_id: volume.id });
    }
    const { data: saved, error: saveError } = await client
      .from("sessions")
      .update({ sandbox_snapshot: snapshot })
      .eq("id", session.id)
      .eq("sandbox_op_id", opId)
      .select("id")
      .maybeSingle();
    if (saveError || !saved) {
      return failAndRelease("session", "volume_snapshot_save_failed", "Saving the snapshot ref of an idle cloud session failed", saveError ?? new Error("The disk lock was lost"), { volume_id: volume.id, snapshot_id: snapshot.id });
    }
  }

  // The lock is renewed just before the delete, so a holder whose lock was taken over never deletes a live disk.
  const { data: held, error: holdError } = await client
    .from("sessions")
    .update({ sandbox_op_at: new Date().toISOString() })
    .eq("id", session.id)
    .eq("sandbox_op_id", opId)
    .select("id")
    .maybeSingle();
  if (holdError || !held) {
    return fail("session", "sandbox_op_lost", "The disk lock of an expiring cloud session was lost, so its volume was kept", holdError ?? new Error("The disk lock was lost"), { volume_id: volume.id });
  }

  try {
    await provider.destroyVolume!(volume);
  } catch (cause) {
    return failAndRelease("execution", "sandbox_destroy_failed", "Deleting the volume of an expired cloud session failed", cause, { volume_id: volume.id });
  }
  return clearVolume(deps, session, opId, fail);
}

async function clearVolume(
  deps: ExpireIdleCloudSessionsDeps,
  session: ExpiringSessionRow,
  opId: string,
  fail: (operation: "session" | "execution", code: string, message: string, error?: unknown) => Promise<Outcome>,
): Promise<Outcome> {
  const { data, error } = await deps.client
    .from("sessions")
    .update({ sandbox_volume: null, sandbox_op_id: null, sandbox_op_at: null })
    .eq("id", session.id)
    .eq("sandbox_op_id", opId)
    .select("id")
    .maybeSingle();
  if (error || !data) return fail("session", "session_expire_failed", "Clearing the volume reference of an expired cloud session failed", error ?? new Error("The disk lock was lost"));
  return "expired";
}
