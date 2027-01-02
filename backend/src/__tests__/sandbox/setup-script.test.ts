import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSetupScript, withPackagesError } from "draft-core/host/setup-script";

let home = "";
beforeEach(() => (home = mkdtempSync(join(tmpdir(), "draft-setup-"))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

const run = (script: string, extra: { remember?: boolean; timeoutMs?: number; secrets?: Record<string, string> } = {}) =>
  runSetupScript({ script, home, secrets: {}, ...extra });

describe("the setup script", () => {
  it("does nothing when there is none", async () => {
    expect(await run("  \n")).toEqual({ status: "none" });
  });

  it("gets the secrets and HOME, and nothing else the process holds", async () => {
    process.env.DRAFT_RUN_TOKEN = "run-token";
    try {
      await run('echo "$MY_SECRET ${DRAFT_RUN_TOKEN:-none} $HOME" > "$HOME/out"', { secrets: { MY_SECRET: "s3cret" } });
    } finally {
      delete process.env.DRAFT_RUN_TOKEN;
    }
    expect(readFileSync(join(home, "out"), "utf8")).toBe(`s3cret none ${home}\n`);
  });

  it("runs once for the same script when it is remembered, and again when it changes", async () => {
    expect((await run("true", { remember: true })).status).toBe("ran");
    expect((await run("true", { remember: true })).status).toBe("unchanged");
    expect((await run("true #2", { remember: true })).status).toBe("ran");
  });

  it("reports a failure with its masked output, and runs it again next time", async () => {
    const script = 'echo "$MY_SECRET"; exit 3';
    const result = await run(script, { remember: true, secrets: { MY_SECRET: "sentinel-value-9f3a" } });
    expect(result).toMatchObject({ status: "failed", exitCode: 3, timedOut: false });
    expect(JSON.stringify(result)).not.toContain("sentinel-value");
    expect((await run(script, { remember: true })).status).toBe("failed");
  });

  it("stops a script that runs too long", async () => {
    expect(await run("sleep 5", { timeoutMs: 100 })).toMatchObject({ status: "failed", timedOut: true });
  });
});

describe("a failed package install", () => {
  it("is reported as a failed setup, once, even when the script worked", () => {
    const env: Record<string, string> = { DRAFT_PACKAGES_ERROR: "No package named ffmpg." };
    expect(withPackagesError({ status: "ran" }, env)).toMatchObject({ status: "failed", tail: "System packages: No package named ffmpg." });
    expect(withPackagesError({ status: "ran" }, env)).toEqual({ status: "ran" });
  });

  it("keeps the script's own failure beside it", () => {
    const result = withPackagesError({ status: "failed", exitCode: 3, timedOut: false, tail: "boom" }, { DRAFT_PACKAGES_ERROR: "No package named x." });
    expect(result).toEqual({ status: "failed", exitCode: 3, timedOut: false, tail: "System packages: No package named x.\nboom" });
  });
});

describe("the package install script", () => {
  const script = join(import.meta.dir, "..", "..", "sandbox", "image", "install-packages.sh");
  const install = (packages: string) => Bun.spawnSync(["sh", script], { env: { PATH: process.env.PATH!, DRAFT_SYSTEM_PACKAGES: packages } });

  it("refuses names apt would read as an option or a removal, and still exits 0", () => {
    const result = install("-o,git-,a*b");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("Skipped an invalid package name.\n".repeat(3));
  });

  it("does nothing without packages", () => {
    expect(install("").stdout.toString()).toBe("");
  });
});
