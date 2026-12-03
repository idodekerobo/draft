import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostConfig } from "../../sandbox/host/config";
import { hostHooksFor } from "../../sandbox/host/harnesses";
import { codexHostHooks } from "../../sandbox/host/harnesses/codex";
import { claudeHostHooks } from "../../sandbox/host/harnesses/claude";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "host-hooks-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const login = (refresh: string, at: string) => JSON.stringify({ auth_mode: "chatgpt", last_refresh: at, tokens: { access_token: `access-${refresh}-long`, refresh_token: refresh } });
const config = (mcp: HostConfig["mcp"] = null): HostConfig => ({ apiBase: "https://api.test", runToken: "run", mcp, sessionId: "s1", workspaceId: "w1", home, seed: { kind: "routine_run" } });

describe("the host's hooks", () => {
  it("know Claude and Codex, and nothing else", () => {
    expect(hostHooksFor("claude")).toBe(claudeHostHooks);
    expect(hostHooksFor("codex")).toBe(codexHostHooks);
    expect(hostHooksFor("pi" as never)).toBeNull();
  });
});

describe("Claude's hook", () => {
  it("writes Draft's tool server into ~/.claude.json, and has no login to send back", () => {
    claudeHostHooks.prepare({ config: config({ url: "https://api.test/mcp", token: "t" }), env: {} });
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers.draft.url).toBe("https://api.test/mcp");
    expect(claudeHostHooks.readLogin).toBeUndefined();
  });

  it("writes nothing when the machine has no tool server", () => {
    claudeHostHooks.prepare({ config: config(), env: {} });
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });
});

describe("Codex's hook", () => {
  const prepare = (env: Record<string, string | undefined>, mcp: HostConfig["mcp"] = null) => codexHostHooks.prepare({ config: config(mcp), env });

  it("writes the login privately, takes it out of the environment, and hides it in the logs", () => {
    const env: Record<string, string | undefined> = { CODEX_AUTH_JSON: login("refresh-r1-long", "2026-01-01T00:00:00Z") };
    const { redactions } = prepare(env);
    expect(env.CODEX_AUTH_JSON).toBeUndefined();
    const path = join(home, ".codex", "auth.json");
    expect(readFileSync(path, "utf8")).toBe(login("refresh-r1-long", "2026-01-01T00:00:00Z"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".codex")).mode & 0o777).toBe(0o700);
    expect(redactions).toContain("refresh-r1-long");
    expect(redactions).toContain("access-refresh-r1-long-long");
  });

  it("writes the profile that hides the login and the host's state, with the tool server's token left out", () => {
    prepare({ CODEX_AUTH_JSON: login("r1", "2026-01-01T00:00:00Z") }, { url: "https://api.test/mcp/runs/r", token: "mcp-secret" });
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain(`${JSON.stringify(join(home, ".codex"))} = "none"`);
    expect(toml).toContain(`${JSON.stringify(join(home, ".draft"))} = "none"`);
    expect(toml).toContain('url = "https://api.test/mcp/runs/r"');
    expect(toml).not.toContain("mcp-secret");
    expect(statSync(join(home, ".codex", "config.toml")).mode & 0o777).toBe(0o600);
  });

  it("keeps a login on the volume that was refreshed after the one the backend sent", () => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), login("newer", "2026-02-01T00:00:00Z"));
    prepare({ CODEX_AUTH_JSON: login("older", "2026-01-01T00:00:00Z") });
    expect(readFileSync(join(home, ".codex", "auth.json"), "utf8")).toBe(login("newer", "2026-02-01T00:00:00Z"));
  });

  it("replaces a login on the volume that is older, damaged or has no refresh time", () => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    for (const onVolume of [login("old", "2025-01-01T00:00:00Z"), "{broken", login("none", "not a date")]) {
      writeFileSync(join(home, ".codex", "auth.json"), onVolume);
      prepare({ CODEX_AUTH_JSON: login("sent", "2026-01-01T00:00:00Z") });
      expect(readFileSync(join(home, ".codex", "auth.json"), "utf8")).toBe(login("sent", "2026-01-01T00:00:00Z"));
    }
  });

  it("refuses a machine with no usable login, and still takes the variable out of the environment", () => {
    for (const sent of [undefined, "", "not json", JSON.stringify({ auth_mode: "chatgpt", tokens: {} })]) {
      const env: Record<string, string | undefined> = { CODEX_AUTH_JSON: sent };
      expect(() => prepare(env)).toThrow("codex_login_missing");
      expect(env.CODEX_AUTH_JSON).toBeUndefined();
    }
    expect(existsSync(join(home, ".codex", "auth.json"))).toBe(false);
  });

  it("reads the login the app server left, and nothing when it is missing or unusable", () => {
    expect(codexHostHooks.readLogin!(home)).toBeNull();
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), "garbage");
    expect(codexHostHooks.readLogin!(home)).toBeNull();
    writeFileSync(join(home, ".codex", "auth.json"), login("r2", "2026-03-01T00:00:00Z"));
    expect(codexHostHooks.readLogin!(home)).toBe(login("r2", "2026-03-01T00:00:00Z"));
  });
});
