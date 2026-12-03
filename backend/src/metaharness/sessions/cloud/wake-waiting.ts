import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../../errors/record-error";
import { productionStartDeps } from "./deps";
import { hasUndeliveredInputs } from "./undelivered-inputs";
import { wakeCloudSession } from "./wake";

const MAX_WOKEN = 10;

/**
 * After a workspace saves a harness login again, wakes the sleeping cloud sessions of that harness that still hold messages,
 * which a refused wake left queued. Never throws: the login is already saved.
 */
export async function wakeSessionsWaitingForLogin(
  client: SupabaseClient,
  workspaceId: string,
  harness: string,
  wake: (input: { workspaceId: string; sessionId: string }) => Promise<unknown> = (input) => wakeCloudSession(input, productionStartDeps()),
): Promise<void> {
  try {
    const { data, error } = await client
      .from("sessions")
      .select("id")
      .eq("workspace_id", workspaceId)
      .eq("harness", harness)
      .eq("execution_target", "sandbox")
      .eq("status", "sleeping")
      .is("deleted_at", null)
      .order("last_event_at", { ascending: false })
      .limit(50);
    if (error) throw error;
    let woken = 0;
    for (const { id } of (data ?? []) as Array<{ id: string }>) {
      if (woken >= MAX_WOKEN) break;
      if (!(await hasUndeliveredInputs(client, { workspaceId, sessionId: id }))) continue;
      woken++;
      void wake({ workspaceId, sessionId: id }).catch((cause) =>
        recordError({ workspaceId, sessionId: id, operation: "session", code: "wake_failed", message: "Waking a session after its login was saved failed", error: cause }));
    }
  } catch (cause) {
    await recordError({ workspaceId, operation: "session", code: "wake_waiting_failed", message: "Looking for sessions waiting on a login failed", error: cause });
  }
}
