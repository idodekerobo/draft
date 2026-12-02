import type { HostConfig } from "../config";

/** What the host does for one harness before it attaches, and what it reads back. The host never names a harness. */
export interface HarnessHostHooks {
  /**
   * Writes the harness's files for this run and takes its login out of the host's environment, so no child inherits it.
   * Throws a message that is safe to log. Returns the secrets the logs must hide.
   */
  prepare(input: { config: HostConfig; env: Record<string, string | undefined> }): { redactions: string[] };
  /**
   * The login as the harness has it now, or null. Set only for a harness whose login the backend keeps and leases: the host
   * sends it back when it changes, and stops when the lease is lost.
   */
  readLogin?(home: string): string | null;
}
