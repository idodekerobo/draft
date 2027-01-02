import { hostServices, ServerError } from "draft-core/host/services";

export type CloudEnvironmentRequestParams = { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; body?: unknown };
export type CloudEnvironmentRequestResult = { ok: true; body: unknown } | { ok: false; error: string };

const PATH = /^(\/secrets\/[A-Za-z_][A-Za-z0-9_]*)?$/;
const METHODS = ["GET", "POST", "PATCH", "DELETE"];

/** The window has no sign-in, so its cloud environment requests go through here. Only paths under it are sent. */
export async function cloudEnvironmentRequest({ method, path, body }: CloudEnvironmentRequestParams): Promise<CloudEnvironmentRequestResult> {
  if (!METHODS.includes(method) || !PATH.test(path)) return { ok: false, error: "invalid_request" };
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) return { ok: false, error: "signed_out" };
  try {
    return { ok: true, body: await hostServices().fetchServerJSON(`workspaces/${workspaceId}/cloud-environment${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "request_failed" };
  }
}
