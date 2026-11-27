import { wakeCloudSession } from "../../cloud-sessions/wake";
import { recordError } from "../../errors/record-error";
import { wakeHomeSession } from "../../home/runtime/wake";
import { loadSession } from "./access";
import type { ControlDeps } from "./types";

export type WakeOutcome = "host" | "cloud_boot" | "home" | "offline" | "ended";

/**
 * Makes a saved input get picked up. An awake host already got the input broadcast. A sleeping cloud session is
 * booted in the background, and a failed boot is recorded: the input waits for the next wake.
 */
export async function wakeSession(deps: ControlDeps, workspaceId: string, sessionId: string): Promise<WakeOutcome> {
  const session = await loadSession(deps.client, workspaceId, sessionId);
  if (!session || session.status === "ended") return "ended";
  if (session.is_home || session.execution_target === "backend") {
    await (deps.wakeHome ?? wakeHomeSession)(sessionId);
    return "home";
  }
  if (session.execution_target === "sandbox" && session.status === "sleeping") {
    void (async () => {
      try {
        await wakeCloudSession({ workspaceId, sessionId }, deps.startDeps());
      } catch (error) {
        await recordError({ workspaceId, sessionId, operation: "session", code: "wake_failed", message: "Waking a sleeping cloud session failed", error });
      }
    })();
    return "cloud_boot";
  }
  return session.status === "host_offline" ? "offline" : "host";
}
