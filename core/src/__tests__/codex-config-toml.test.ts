import { describe, expect, it } from "bun:test";
import { codexSessionConfigToml } from "../harnesses/codex/config-toml";

const base = { codexHome: "/data/.codex", hiddenPaths: ["/data/.draft"], mcpUrl: null };

describe("a Codex cloud session's config", () => {
  it("puts the profile choice before any table, and names it in a table below", () => {
    const toml = codexSessionConfigToml(base);
    expect(toml.indexOf('default_permissions = "draft_cloud"')).toBeLessThan(toml.indexOf("["));
    expect(toml).toContain("[permissions.draft_cloud.filesystem]");
  });

  it("lets commands write the workspace, its .git and /tmp, and hides the login, its state and the host's state", () => {
    const toml = codexSessionConfigToml(base);
    expect(toml).toContain('":workspace_roots" = { "." = "write", ".git" = "write" }');
    expect(toml).toContain('"/tmp" = "write"');
    expect(toml).toContain('"/data/.codex" = "none"');
    expect(toml).toContain('"/data/.draft" = "none"');
  });

  it("keeps Codex's own helper files readable under the hidden folder", () => {
    expect(codexSessionConfigToml(base)).toContain('"/data/.codex/tmp" = "read"');
  });

  it("keeps secret-looking variables out of the commands' environment, and turns apps off", () => {
    const toml = codexSessionConfigToml(base);
    expect(toml).toContain('exclude = ["DRAFT_*TOKEN*", "DRAFT_SEED", "DRAFT_CLOUD_ENV_VARS", "CODEX_AUTH_JSON", "CLAUDE_CODE_OAUTH_TOKEN"]');
    expect(toml).not.toContain('"*KEY*"');
    expect(toml).toContain("apps = false");
  });

  it("names Draft's tool server with a token from the environment, never in the file", () => {
    const toml = codexSessionConfigToml({ ...base, mcpUrl: "https://api.example.com/mcp/runs/r1" });
    expect(toml).toContain('url = "https://api.example.com/mcp/runs/r1"');
    expect(toml).toContain('bearer_token_env_var = "DRAFT_MCP_TOKEN"');
    expect(codexSessionConfigToml(base)).not.toContain("mcp_servers");
  });

  it("quotes a path, so a quote in it cannot end the string", () => {
    expect(codexSessionConfigToml({ ...base, hiddenPaths: ['/data/a"b'] })).toContain('"/data/a\\"b" = "none"');
  });
});
