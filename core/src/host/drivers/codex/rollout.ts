import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

/** Codex writes one rollout file per thread, under `sessions/YYYY/MM/DD`. It alone is enough to resume the thread. */
const ROLLOUT_PATH = (threadId: string) => new RegExp(`^sessions/\\d{4}/\\d{2}/\\d{2}/rollout-[0-9T-]+-${threadId.replace(/[^0-9a-f-]/gi, "")}\\.jsonl$`);
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ROLLOUT_LABEL = "codex-rollout.jsonl";
export const ROLLOUT_META_LABEL = "codex-rollout-meta.json";

export const isThreadId = (value: unknown): value is string => typeof value === "string" && THREAD_ID.test(value);

/** The rollout's path under the Codex home, for example `sessions/2026/12/02/rollout-...-<thread>.jsonl`, or null when it is not on disk yet. */
export function findRollout(codexHome: string, threadId: string): string | null {
  if (!isThreadId(threadId)) return null;
  const root = join(codexHome, "sessions");
  const wanted = ROLLOUT_PATH(threadId);
  const walk = (relative: string, depth: number): string | null => {
    const absolute = join(codexHome, relative);
    if (!existsSync(absolute)) return null;
    if (depth === 3) {
      for (const name of readdirSync(absolute)) {
        const candidate = `${relative}/${name}`;
        if (wanted.test(candidate)) return candidate;
      }
      return null;
    }
    for (const name of readdirSync(absolute).sort().reverse()) {
      if (!/^\d+$/.test(name)) continue;
      const found = walk(`${relative}/${name}`, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return existsSync(root) ? walk("sessions", 0) : null;
}

/** True when the text is a whole rollout of this thread: every line is JSON and the first record names the thread. A stray line fails Codex's own parse. */
export function validRollout(text: string, threadId: string): boolean {
  const lines = text.split("\n").filter((line) => line !== "");
  if (lines.length === 0) return false;
  try {
    const records = lines.map((line) => JSON.parse(line) as { type?: unknown; payload?: { id?: unknown } });
    return records[0]!.type === "session_meta" && records[0]!.payload?.id === threadId;
  } catch {
    return false;
  }
}

export function validRolloutFile(path: string, threadId: string): boolean {
  try {
    return statSync(path).isFile() && validRollout(readFileSync(path, "utf8"), threadId);
  } catch {
    return false;
  }
}

export interface RolloutMeta {
  threadId: string;
  relativePath: string;
  cliVersion: string | null;
}

/** Reads a backup's description. A path that is not a rollout of this thread under `sessions` is refused, so a restore cannot write elsewhere. */
export function parseRolloutMeta(text: string, threadId: string): RolloutMeta | null {
  try {
    const meta = JSON.parse(text) as Partial<RolloutMeta>;
    if (meta.threadId !== threadId || typeof meta.relativePath !== "string" || !ROLLOUT_PATH(threadId).test(meta.relativePath)) return null;
    return { threadId, relativePath: meta.relativePath, cliVersion: typeof meta.cliVersion === "string" ? meta.cliVersion : null };
  } catch {
    return null;
  }
}
