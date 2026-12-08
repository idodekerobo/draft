import { serviceClient } from "../db/client";
import { recordError } from "../errors/record-error";
import { productionStartDeps } from "../metaharness/sessions/cloud/deps";
import { reviveCloudSession } from "../metaharness/sessions/cloud/resume";
import { restoreCloudSessionDisk } from "../metaharness/sessions/cloud/restore";
import { beginCloudSessionWake } from "../metaharness/sessions/cloud/wake";
import { errorResponse } from "./sessions-live-shared";

const REVIVE_REFUSALS = {
  not_owner: ["owner_must_resume", 409],
  not_resumable: ["session_not_resumable", 409],
  busy: ["session_busy", 409],
} as const;

/**
 * Revives the session when it has ended, then wakes it. A session whose volume expired first gets a new one from its
 * snapshot. Answers a Response only when it refuses or fails.
 */
export async function reviveAndWake(workspaceId: string, sessionId: string, userId: string, wake = true): Promise<Response | "revived" | "already_running"> {
  let outcome: Awaited<ReturnType<typeof reviveCloudSession>>;
  try {
    outcome = await reviveCloudSession(serviceClient, { workspaceId, sessionId, userId });
    if (outcome === "not_resumable") {
      const restored = await restoreCloudSessionDisk({ client: serviceClient, provider: () => productionStartDeps().provider }, { workspaceId, sessionId, userId });
      if (restored === "failed") return errorResponse("session_resume_failed", 500, undefined, workspaceId, sessionId);
      if (restored === "busy") return errorResponse("session_busy", 409);
      if (restored === "restored") outcome = await reviveCloudSession(serviceClient, { workspaceId, sessionId, userId });
    }
  } catch (error) {
    return errorResponse("session_resume_failed", 500, error, workspaceId, sessionId);
  }
  if (outcome !== "ok" && outcome !== "not_ended") {
    const [code, status] = REVIVE_REFUSALS[outcome];
    return errorResponse(code, status);
  }
  if (!wake) return outcome === "ok" ? "revived" : "already_running";
  try {
    const begun = await beginCloudSessionWake({ workspaceId, sessionId }, productionStartDeps());
    if (begun.status === "claimed") {
      begun.launch.catch((error) => recordError({ workspaceId, sessionId, operation: "session", code: "resume_wake_failed", message: "Waking a resumed cloud session failed", error }));
    }
  } catch (error) {
    // The session sleeps on its disk, so the next message or Resume wakes it.
    await recordError({ workspaceId, sessionId, operation: "session", code: "resume_wake_failed", message: "Waking a resumed cloud session failed", error });
  }
  return outcome === "ok" ? "revived" : "already_running";
}
