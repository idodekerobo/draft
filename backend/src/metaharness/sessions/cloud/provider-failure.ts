import { FlyMachineWaitTimeoutError, FlyMachinesApiError } from "../metaharness/sandbox/providers/fly/fly-machines";

/** The failure code of a launch that failed because the provider was unreachable or overloaded, not because the session is broken. */
export const SANDBOX_UNAVAILABLE = "sandbox_unavailable";

const TRANSIENT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_NAMES = new Set(["AbortError", "TimeoutError"]);
const TRANSIENT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket"]);

/**
 * True for a failure that a later try can fix: the provider timed out, could not be reached, or answered that it was busy
 * or down. A rejected request (bad credentials, a missing app, a refused configuration) is not, and neither is anything
 * unrecognised, so a real problem is never retried forever or hidden as an outage.
 */
export function isTransientProviderFailure(cause: unknown): boolean {
  if (cause instanceof FlyMachinesApiError) return TRANSIENT_STATUSES.has(cause.status);
  if (cause instanceof FlyMachineWaitTimeoutError) return true;
  if (!(cause instanceof Error)) return false;
  if (TRANSIENT_NAMES.has(cause.name)) return true;
  const code = (cause as { code?: unknown }).code;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  return cause instanceof TypeError && /fetch failed|network|socket|connection/i.test(cause.message);
}
