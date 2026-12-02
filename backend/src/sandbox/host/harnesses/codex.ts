import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexSessionConfigToml } from "draft-core/harnesses/codex/config-toml";
import { parseCodexAuthJson } from "draft-core/harnesses/codex/credential";
import { restoreCodexRollout } from "./codex-restore";
import type { HarnessHostHooks } from "./types";

const AUTH_ENV = "CODEX_AUTH_JSON";

function writePrivate(path: string, content: string): void {
  const tmp = `${path}.draft-${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

const refreshedAt = (authJson: string): number => {
  try {
    const parsed = JSON.parse(authJson) as { last_refresh?: unknown };
    const time = typeof parsed.last_refresh === "string" ? Date.parse(parsed.last_refresh) : NaN;
    return Number.isNaN(time) ? 0 : time;
  } catch {
    return 0;
  }
};

/** Every string of the login a log line could carry. */
function secretsOf(authJson: string): string[] {
  try {
    const parsed = JSON.parse(authJson) as { OPENAI_API_KEY?: unknown; tokens?: Record<string, unknown> };
    const values = [parsed.OPENAI_API_KEY, ...Object.values(parsed.tokens ?? {})];
    return [authJson, ...values.filter((value): value is string => typeof value === "string" && value.length > 8)];
  } catch {
    return [authJson];
  }
}

/**
 * Codex's login is a file the app server rewrites when it refreshes the login, and the old refresh token stops working.
 * A volume that already holds a login refreshed at or after the one the backend sent keeps it: the backend's copy may be
 * older than the volume's after a sleep whose checkpoint did not arrive.
 */
export const codexHostHooks: HarnessHostHooks = {
  prepare({ config, env }) {
    const sent = env[AUTH_ENV];
    delete env[AUTH_ENV];
    if (!sent || !parseCodexAuthJson(sent)) throw new Error("codex_login_missing: the machine was not given a usable Codex login");
    const codexHome = join(config.home, ".codex");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    chmodSync(codexHome, 0o700);
    const authPath = join(codexHome, "auth.json");
    const onVolume = existsSync(authPath) ? readFileSync(authPath, "utf8") : null;
    const keepVolume = onVolume !== null && parseCodexAuthJson(onVolume) !== null && refreshedAt(onVolume) >= refreshedAt(sent) && refreshedAt(onVolume) > 0;
    if (!keepVolume) writePrivate(authPath, sent);
    writePrivate(
      join(codexHome, "config.toml"),
      codexSessionConfigToml({ codexHome, hiddenPaths: [join(config.home, ".draft")], mcpUrl: config.mcp?.url ?? null }),
    );
    return { redactions: [...secretsOf(sent), ...(keepVolume ? secretsOf(onVolume) : [])] };
  },

  restoreSession: ({ services, base, hostId, home, nativeSessionId }) => restoreCodexRollout(services, base, hostId, join(home, ".codex"), nativeSessionId),

  readLogin(home) {
    const path = join(home, ".codex", "auth.json");
    if (!existsSync(path)) return null;
    const text = readFileSync(path, "utf8");
    return parseCodexAuthJson(text) ? text : null;
  },
};
