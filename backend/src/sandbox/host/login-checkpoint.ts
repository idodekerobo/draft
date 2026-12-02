import type { HostServices } from "draft-core/host/services";
import { hostLog, messageOf } from "./log";

export interface LoginCheckpoints {
  /** Sends the login to the backend when the harness has changed it since the last send. Never throws. */
  tick(): Promise<void>;
  /** The login fields for the sleep request, or none when the backend already has the newest login. */
  forSleep(): Record<string, unknown>;
}

/**
 * Keeps the backend's copy of a harness login from falling behind the file on the volume. Each send carries a higher
 * revision than the last, and the backend keeps only the newest, so a late or repeated send changes nothing.
 * `read` is null for a harness whose login the backend does not keep.
 */
export function loginCheckpoints(services: HostServices, base: string, hostId: string, read: (() => string | null) | null): LoginCheckpoints {
  let lastSent: string | null = null;
  let revision = 0;

  const changed = (): string | null => {
    if (!read) return null;
    try {
      const login = read();
      return login !== null && login !== lastSent ? login : null;
    } catch (error) {
      hostLog("error", "login_read_failed", { reason: messageOf(error) });
      return null;
    }
  };

  return {
    async tick() {
      const login = changed();
      if (login === null) return;
      revision += 1;
      try {
        await services.fetchServer(`${base}/host/login`, { method: "POST", body: JSON.stringify({ hostId, login, loginRevision: revision }), signal: AbortSignal.timeout(15_000) });
        lastSent = login;
        hostLog("info", "login_checkpoint_sent", { revision });
      } catch (error) {
        hostLog("error", "login_checkpoint_failed", { revision, reason: messageOf(error) });
      }
    },
    forSleep() {
      const login = changed();
      if (login === null) return {};
      revision += 1;
      return { login, loginRevision: revision };
    },
  };
}
