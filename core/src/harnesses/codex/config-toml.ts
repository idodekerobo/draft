/** What a cloud session's Codex config needs from the machine. */
export interface CodexSessionConfig {
  /** Where Codex keeps its login and state. Commands the agent runs cannot read it, but Codex may read its helper files. */
  codexHome: string;
  /** Other folders the agent's commands must not see, such as the host's own state. */
  hiddenPaths: readonly string[];
  /** Draft's tool server for the session, or null. The bearer token comes from DRAFT_MCP_TOKEN in the app server's environment. */
  mcpUrl: string | null;
}

const quote = (value: string): string => JSON.stringify(value);

/**
 * The config.toml of a Codex session in a sandbox machine. The permission profile lets commands write the workspace
 * (its `.git` too), read the system, and write /tmp, and hides the login and the host's state. The thread must not set
 * its own sandbox, or Codex drops this profile, and the app server must start in the workspace folder, which is the root
 * the profile means by ".". Draft's own secrets are kept out of the commands' environment. Apps are
 * off, as in a routine, so the login's own connectors do not stand in for Draft's tools.
 */
export function codexSessionConfigToml(config: CodexSessionConfig): string {
  const hidden = config.hiddenPaths.map((path) => `${quote(path)} = "none"`);
  return [
    // A top-level key must come before any table.
    'default_permissions = "draft_cloud"',
    "",
    "[features]",
    "apps = false",
    "",
    "[permissions.draft_cloud.filesystem]",
    '":minimal" = "read"',
    '":workspace_roots" = { "." = "write", ".git" = "write" }',
    '"/tmp" = "write"',
    `${quote(config.codexHome)} = "none"`,
    `${quote(`${config.codexHome}/tmp`)} = "read"`,
    ...hidden,
    "",
    "[shell_environment_policy]",
    'inherit = "all"',
    // The workspace's secrets are often named *KEY* or *TOKEN*, which Codex would otherwise leave out.
    "ignore_default_excludes = true",
    // Draft's own secrets, by name. A broad pattern such as *KEY* would also hide the workspace's cloud environment
    // variables, which are there for the commands to use.
    'exclude = ["DRAFT_*TOKEN*", "DRAFT_SEED", "DRAFT_CLOUD_ENV_VARS", "CODEX_AUTH_JSON", "CLAUDE_CODE_OAUTH_TOKEN"]',
    "",
    ...(config.mcpUrl
      ? ["[mcp_servers.draft]", `url = ${quote(config.mcpUrl)}`, 'bearer_token_env_var = "DRAFT_MCP_TOKEN"', 'default_tools_approval_mode = "approve"', ""]
      : []),
  ].join("\n");
}
