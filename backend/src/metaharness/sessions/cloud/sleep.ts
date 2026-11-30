import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../../errors/record-error";
import { type CloudSessionRef, wakeIfUndelivered } from "./undelivered-inputs";

export interface SleepCloudSessionInput extends CloudSessionRef {
  /** The host's run. It succeeds when the session sleeps. */
  runId: string;
}

export interface SleepCloudSessionDeps {
  client: SupabaseClient;
  /** Starts a run of the session. Called after the sleep committed, when an input is waiting. */
  wake: (session: CloudSessionRef) => Promise<unknown>;
}

/**
 * `sleeping`: the sleep is committed, and stays committed. The old host must exit, even if a later input wakes the session.
 * `inputs_pending`: a message waits, so the host keeps the session and delivers it.
 * `session_ended` and `session_changed` are answers. `failed` has been recorded; the host asks again.
 */
export type SleepCloudSessionOutcome = "sleeping" | "inputs_pending" | "session_changed" | "session_ended" | "failed";

/**
 * Sleeps a cloud session once its host is idle. The decision and the change are one database transaction
 * (`sleep_cloud_session`), so a message cannot slip in between the check and the sleep. A repeat of the request from the
 * same run answers `sleeping` again, so a host that lost the response learns the outcome by asking. A failed wake after the
 * commit never undoes the sleep: the scheduled retry of undelivered work wakes the session.
 */
export async function sleepCloudSession(input: SleepCloudSessionInput, deps: SleepCloudSessionDeps): Promise<SleepCloudSessionOutcome> {
  const { client, wake } = deps;
  const { workspaceId, sessionId, runId } = input;

  const { data, error } = await client.rpc("sleep_cloud_session", { p_session_id: sessionId, p_workspace_id: workspaceId, p_run_id: runId });
  if (error) {
    await recordError({ client, workspaceId, sessionId, agentRunId: runId, operation: "session", code: "session_sleep_failed", message: "Sleeping a cloud session failed", error });
    return "failed";
  }
  switch (data) {
    case "committed":
      break;
    case "refused_pending":
      return "inputs_pending";
    case "ended":
      return "session_ended";
    default:
      return "session_changed";
  }

  try {
    await wakeIfUndelivered(client, { workspaceId, sessionId }, wake);
  } catch (wakeError) {
    await recordError({ client, workspaceId, sessionId, agentRunId: runId, operation: "session", code: "session_sleep_failed", message: "Waking a cloud session for an input that arrived during its sleep failed", error: wakeError });
  }
  return "sleeping";
}
