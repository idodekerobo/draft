import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../../errors/record-error";
import { type CloudSessionRef, failUndeliveredInputs } from "./undelivered-inputs";

const BATCH = 20;
const LEASE = "2 minutes";
/** After this many tries a session is left alone and the failure is recorded, so a real fault is surfaced and not retried forever. */
export const WAKE_RETRY_MAX_ATTEMPTS = 12;

export interface RetryUndeliveredWakesDeps {
  client: SupabaseClient;
  /** Starts a run of a sleeping session and answers how it ended. The wake claim inside it decides which caller starts the machine. */
  wake: (session: CloudSessionRef) => Promise<unknown>;
  limit?: number;
}

export interface RetryUndeliveredWakesResult {
  claimed: number;
  woken: number;
  failed: number;
}

const statusOf = (outcome: unknown): string | null =>
  outcome && typeof outcome === "object" && "status" in outcome && typeof (outcome as { status: unknown }).status === "string" ? (outcome as { status: string }).status : null;

/**
 * Wakes sleeping cloud sessions that have a message waiting for a machine. A message that landed while its session slept
 * normally wakes it at once; this is for the one whose wake failed or was lost. Each pass takes a small batch, oldest due
 * first, and leases each session so concurrent passes do not repeat it. A failed wake backs the session off, up to a cap;
 * an ended session is not retried; an uncertain message is not replayed, since only queued and delivering ones count.
 */
export async function retryUndeliveredWakes(deps: RetryUndeliveredWakesDeps): Promise<RetryUndeliveredWakesResult> {
  const { client, wake } = deps;
  const result: RetryUndeliveredWakesResult = { claimed: 0, woken: 0, failed: 0 };
  const { data, error } = await client.rpc("claim_sleeping_sessions_with_inputs", { p_limit: deps.limit ?? BATCH, p_lease: LEASE, p_max_attempts: WAKE_RETRY_MAX_ATTEMPTS });
  if (error) throw error;
  const claimed = (data ?? []) as Array<{ session_id: string; workspace_id: string; attempts: number }>;
  result.claimed = claimed.length;

  for (const row of claimed) {
    const session = { workspaceId: row.workspace_id, sessionId: row.session_id };
    let succeeded = false;
    try {
      const status = statusOf(await wake(session));
      // Another caller already woke it, or it ended: either way there is nothing left to retry.
      succeeded = status === "woken" || status === "not_claimed" || status === "ended";
      if (status === "woken") result.woken++;
    } catch (cause) {
      await recordError({ client, ...session, operation: "session", code: "wake_retry_failed", message: "Waking a sleeping cloud session for its waiting message failed", error: cause });
    }
    // The last try failed: the session keeps sleeping, its waiting messages fail so the sender can resend, and the
    // retry count resets so a resend starts fresh.
    let gaveUp = false;
    if (!succeeded) {
      result.failed++;
      if (row.attempts >= WAKE_RETRY_MAX_ATTEMPTS) {
        await recordError({ client, ...session, operation: "session", code: "wake_retry_exhausted", message: `A sleeping cloud session could not be woken for its waiting message after ${row.attempts} tries, so the message failed` });
        try {
          await failUndeliveredInputs(client, session, "wake_failed");
          gaveUp = true;
        } catch (cause) {
          await recordError({ client, ...session, operation: "session", code: "wake_inputs_failed", message: "Failing the waiting messages of a cloud session that could not wake failed", error: cause });
        }
      }
    }
    const { error: settleError } = await client.rpc("settle_wake_retry", { p_session_id: row.session_id, p_succeeded: succeeded || gaveUp });
    if (settleError) await recordError({ client, ...session, operation: "session", code: "wake_retry_settle_failed", message: "Recording the result of a wake retry failed", error: settleError });
  }
  return result;
}
