import type { HostServices } from "draft-core/host/services";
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
  /**
   * Puts the harness's session back on a volume that lost it, from the server's backup. True when the session is on the volume.
   * Throws when a backup exists but cannot be used. Omitted by a harness that has no backup to restore.
   */
  restoreSession?(input: { services: HostServices; base: string; hostId: string; home: string; nativeSessionId: string }): Promise<boolean>;
}
