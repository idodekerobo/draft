import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { HostServices } from "draft-core/host/services";
import { restoreCodexRollout } from "../../sandbox/host/harnesses/codex-restore";

const THREAD = "01a2380e-06ff-7852-b734-d34bca1196cb";
const REL = `sessions/2026/12/02/rollout-2026-12-02T19-39-34-${THREAD}.jsonl`;
const rollout = `${JSON.stringify({ type: "session_meta", payload: { id: THREAD } })}\n`;

let codexHome: string;
const realFetch = globalThis.fetch;
beforeEach(() => {
  codexHome = mkdtempSync(join(tmpdir(), "restore-"));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(codexHome, { recursive: true, force: true });
});

function setup(files: Record<string, Buffer>, downloads: Array<{ file: string; signedUrl: string }> | undefined = Object.keys(files).map((f) => ({ file: f, signedUrl: `https://store/${f}` }))) {
  globalThis.fetch = (async (url: string) => (files[String(url).replace("https://store/", "")] ? new Response(files[String(url).replace("https://store/", "")]) : new Response("no", { status: 404 }))) as never;
  const calls: string[] = [];
  const services = { fetchServerJSON: async (path: string) => (calls.push(path), { downloads }) } as unknown as HostServices;
  return { services, calls };
}
const backup = (text = rollout, meta: unknown = { threadId: THREAD, relativePath: REL }) => ({
  "codex-rollout.jsonl": gzipSync(Buffer.from(text)),
  "codex-rollout-meta.json": gzipSync(Buffer.from(JSON.stringify(meta))),
});

describe("restoring a Codex rollout", () => {
  it("writes the backup at its original path, privately", async () => {
    const { services } = setup(backup());
    expect(await restoreCodexRollout(services, "base", "h", codexHome, THREAD)).toBe(true);
    expect(readFileSync(join(codexHome, REL), "utf8")).toBe(rollout);
  });

  it("does nothing when the rollout is already on the volume", async () => {
    mkdirSync(join(codexHome, "sessions/2026/12/02"), { recursive: true });
    writeFileSync(join(codexHome, REL), rollout);
    const { services, calls } = setup({});
    expect(await restoreCodexRollout(services, "base", "h", codexHome, THREAD)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("reports no backup when the server has none", async () => {
    expect(await restoreCodexRollout(setup({}, []).services, "base", "h", codexHome, THREAD)).toBe(false);
    expect(await restoreCodexRollout(setup({}, undefined).services, "base", "h", codexHome, THREAD)).toBe(false);
  });

  it("writes nothing from a damaged backup or a description that points elsewhere", async () => {
    await expect(restoreCodexRollout(setup(backup(`Connecting...\n${rollout}`)).services, "base", "h", codexHome, THREAD)).rejects.toThrow("rollout_backup_invalid");
    await expect(restoreCodexRollout(setup(backup(rollout, { threadId: THREAD, relativePath: "../../auth.json" })).services, "base", "h", codexHome, THREAD)).rejects.toThrow("rollout_backup_invalid");
    expect(existsSync(join(codexHome, "sessions"))).toBe(false);
  });
});
