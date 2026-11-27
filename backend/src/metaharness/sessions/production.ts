import { productionStartDeps } from "../../cloud-sessions/deps";
import { appUrl } from "../../config";
import { serviceClient } from "../../db/client";
import { deliverWaiting, deliverWatches } from "./watches";
import type { ControlDeps } from "./types";

/** The deployment's session control: the service client, the sandbox settings and the app's address. */
export function productionControlDeps(): ControlDeps {
  return { client: serviceClient, startDeps: productionStartDeps, appUrl };
}

/**
 * Called after a response that can finish a watched reply: a turn that settled, a message that failed, a session that
 * ended. Runs behind the response and never throws.
 */
export function notifyWatches(workspaceId: string, sessionId: string): void {
  void deliverWatches(productionControlDeps(), workspaceId, sessionId).catch(() => undefined);
}

/** Called after a session posts a request for a person: its watchers are told it is waiting. Runs behind the response and never throws. */
export function notifyWaiting(workspaceId: string, sessionId: string): void {
  void deliverWaiting(productionControlDeps(), workspaceId, sessionId).catch(() => undefined);
}
