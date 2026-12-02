import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { putSigned, uploadRawFiles } from "../../raw-upload";
import { hostServices } from "../../services";
import type { DriverHost } from "../harness-driver";
import { findRollout, ROLLOUT_LABEL, ROLLOUT_META_LABEL, validRolloutFile, type RolloutMeta } from "./rollout";

export const codexHome = (): string => process.env.CODEX_HOME ?? join(process.env.HOME ?? homedir(), ".codex");

let running: Promise<boolean> | null = null;

/**
 * Uploads the thread's rollout and a small description of it, when either changed. A rollout that does not parse is never
 * uploaded, so a damaged file cannot replace a good backup. One upload runs at a time. True when the server has the latest.
 */
export function backupRollout(host: DriverHost, threadId: string): Promise<boolean> {
  running ??= upload(host, threadId).finally(() => {
    running = null;
  });
  return running;
}

async function upload(host: DriverHost, threadId: string): Promise<boolean> {
  try {
    const home = codexHome();
    const relativePath = findRollout(home, threadId);
    if (!relativePath) return true;
    const rollout = join(home, relativePath);
    if (!validRolloutFile(rollout, threadId)) {
      host.reportError("rollout backup", new Error("rollout_invalid"));
      return false;
    }
    const metaPath = join(process.env.HOME ?? homedir(), ".draft", "rollout-meta.json");
    const meta: RolloutMeta = { threadId, relativePath, cliVersion: host.state().harnessVersion ?? null };
    const text = JSON.stringify(meta);
    if (!existsSync(metaPath) || readFileSync(metaPath, "utf8") !== text) {
      mkdirSync(dirname(metaPath), { recursive: true, mode: 0o700 });
      writeFileSync(metaPath, text, { mode: 0o600 });
    }
    const rawUploads = await uploadRawFiles(
      [{ label: ROLLOUT_LABEL, path: rollout }, { label: ROLLOUT_META_LABEL, path: metaPath }],
      host.state().rawUploads,
      {
        requestUrls: async (files) =>
          (await hostServices().fetchServerJSON<{ uploads: Array<{ file: string; signedUrl: string }> }>(`${host.base}/raw`, {
            method: "POST",
            body: JSON.stringify({ hostId: host.state().hostId, files }),
          })).uploads,
        put: putSigned,
        complete: async () => {
          await hostServices().fetchServer(`${host.base}/raw/complete`, { method: "POST", body: JSON.stringify({ hostId: host.state().hostId }) });
        },
      },
    );
    if (rawUploads !== host.state().rawUploads) host.persist({ rawUploads });
    return true;
  } catch (error) {
    host.reportError("rollout backup", error);
    return false;
  }
}
