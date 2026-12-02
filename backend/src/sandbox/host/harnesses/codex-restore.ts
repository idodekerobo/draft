import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { HostServices } from "draft-core/host/services";
import { findRollout, parseRolloutMeta, validRollout } from "draft-core/host/drivers/codex/rollout";
import { ROLLOUT_LABEL, ROLLOUT_META_LABEL } from "draft-core/host/drivers/codex/rollout";

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`rollout_download_failed_${response.status}`);
  return gunzipSync(Buffer.from(await response.arrayBuffer()));
}

/**
 * Puts a thread's rollout back on a volume that lost it, from the server's backup. Codex rebuilds the rest of its state from
 * the rollout alone. Nothing is written unless the rollout parses and names this thread. True when the thread is on the volume.
 */
export async function restoreCodexRollout(services: HostServices, base: string, hostId: string, codexHome: string, threadId: string): Promise<boolean> {
  if (findRollout(codexHome, threadId)) return true;
  const { downloads } = await services.fetchServerJSON<{ downloads?: Array<{ file: string; signedUrl: string }> }>(`${base}/raw/download`, {
    method: "POST",
    body: JSON.stringify({ hostId }),
  });
  const link = (file: string) => downloads?.find((entry) => entry.file === file)?.signedUrl;
  const rolloutUrl = link(ROLLOUT_LABEL);
  const metaUrl = link(ROLLOUT_META_LABEL);
  if (!rolloutUrl || !metaUrl) return false;
  const [rollout, metaText] = await Promise.all([download(rolloutUrl), download(metaUrl)]);
  const meta = parseRolloutMeta(metaText.toString("utf8"), threadId);
  if (!meta || !validRollout(rollout.toString("utf8"), threadId)) throw new Error("rollout_backup_invalid");
  const target = join(codexHome, meta.relativePath);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.draft-${process.pid}.tmp`;
  writeFileSync(temp, rollout, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, target);
  return true;
}
