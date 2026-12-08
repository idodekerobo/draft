import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../../errors/record-error";
import type { SandboxProvider, VolumeRef } from "../../sandbox/providers";
import { parseSnapshotRef, snapshotUsable } from "./session-sandbox";

/** `has_volume` means the session still has its live disk, so the caller revives it directly. */
export type RestoreOutcome = "restored" | "has_volume" | "not_owner" | "not_resumable" | "busy" | "failed";

const CLAIM_OUTCOMES: ReadonlySet<string> = new Set(["ok", "has_volume", "not_owner", "not_resumable", "busy"]);

export interface RestoreDeps {
  client: SupabaseClient;
  /** Read only when a restore is needed, so a session that still has its disk needs no sandbox settings. */
  provider: () => SandboxProvider;
  now?: () => Date;
  newId?: () => string;
}

/**
 * Gives the owner's expired session a new volume from its snapshot, under the disk lock, so a revive can wake it.
 * A volume made for a restore that then cannot be saved is deleted again.
 */
export async function restoreCloudSessionDisk(deps: RestoreDeps, input: { workspaceId: string; sessionId: string; userId: string }): Promise<RestoreOutcome> {
  const { client } = deps;
  const { workspaceId, sessionId } = input;
  const opId = (deps.newId ?? randomUUID)();
  const { data: claim, error: claimError } = await client.rpc("claim_cloud_session_restore", {
    p_session_id: sessionId,
    p_workspace_id: workspaceId,
    p_user_id: input.userId,
    p_op_id: opId,
  });
  if (claimError) throw claimError;
  if (typeof claim !== "string" || !CLAIM_OUTCOMES.has(claim)) throw new Error(`claim_cloud_session_restore answered ${String(claim)}`);
  if (claim !== "ok") return claim as RestoreOutcome;

  const fail = async (code: string, message: string, error?: unknown, detail: Record<string, unknown> = {}) => {
    await recordError({ client, workspaceId, sessionId, operation: "session", code, message, error, detail });
  };
  const release = async () => {
    const { error } = await client.from("sessions").update({ sandbox_op_id: null, sandbox_op_at: null }).eq("id", sessionId).eq("sandbox_op_id", opId);
    if (error) await fail("sandbox_op_release_failed", "Releasing the disk lock of a cloud session failed", error);
  };

  const { data: row, error: readError } = await client.from("sessions").select("sandbox_snapshot").eq("id", sessionId).eq("workspace_id", workspaceId).maybeSingle();
  const snapshot = parseSnapshotRef((row as { sandbox_snapshot?: unknown } | null)?.sandbox_snapshot);
  if (readError || !snapshotUsable(snapshot, (deps.now ?? (() => new Date()))())) {
    if (readError) await fail("session_restore_failed", "Reading the snapshot of an expired cloud session failed", readError);
    await release();
    return readError ? "failed" : "not_resumable";
  }

  let provider: SandboxProvider;
  let volume: VolumeRef;
  try {
    provider = deps.provider();
    if (!provider.createVolumeFromSnapshot) {
      await release();
      return "not_resumable";
    }
    volume = await provider.createVolumeFromSnapshot(snapshot);
  } catch (cause) {
    await fail("volume_restore_failed", "Making a volume from a cloud session's snapshot failed", cause, { snapshot_id: snapshot.id });
    await release();
    return "failed";
  }

  const { data: saved, error: saveError } = await client
    .from("sessions")
    // last_event_at moves, so the next expiry neither picks the restored disk up at once nor reuses the old snapshot.
    .update({ sandbox_volume: volume, sandbox_machine_released_at: new Date().toISOString(), last_event_at: new Date().toISOString(), sandbox_op_id: null, sandbox_op_at: null })
    .eq("id", sessionId)
    .eq("sandbox_op_id", opId)
    .select("id")
    .maybeSingle();
  if (saveError || !saved) {
    await fail("volume_restore_save_failed", "Saving the restored volume of a cloud session failed", saveError ?? new Error("The disk lock was lost"), { volume_id: volume.id });
    try {
      await provider.destroyVolume?.(volume);
    } catch (cause) {
      await fail("sandbox_destroy_failed", "Deleting a restored volume that could not be saved failed", cause, { volume_id: volume.id });
    }
    await release();
    return "failed";
  }
  return "restored";
}
