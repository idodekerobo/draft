import { hostServices, ServerError } from "draft-core/host/services";

export type RoomsRequestParams = { method: "GET" | "POST" | "PATCH"; path: string; body?: unknown };
export type RoomsRequestResult = { ok: true; body: unknown } | { ok: false; error: string };

const ROOMS_PATH = /^(\/[A-Za-z0-9-]+)*(\?before=\d+)?$/;
const METHODS = ["GET", "POST", "PATCH"];

/** The window has no sign-in, so its Rooms requests go through here. Only paths under the workspace's rooms are sent. */
export async function roomsRequest({ method, path, body }: RoomsRequestParams): Promise<RoomsRequestResult> {
  if (!METHODS.includes(method) || !ROOMS_PATH.test(path)) return { ok: false, error: "invalid_request" };
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) return { ok: false, error: "signed_out" };
  try {
    return { ok: true, body: await hostServices().fetchServerJSON(`workspaces/${workspaceId}/rooms${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "request_failed" };
  }
}
