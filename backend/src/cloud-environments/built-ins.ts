/** What every sandbox has before a workspace adds anything. Shown to people and agents, changed only here. */

/** Hosts a cloud session may reach besides its model provider, the API and the storage host. */
export const CLOUD_EGRESS_HOSTS = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "api.anthropic.com",
] as const;

/** The same, plus the model hosts the image's start script always opens. */
export const ALWAYS_ALLOWED_HOSTS: readonly string[] = [...CLOUD_EGRESS_HOSTS, "chatgpt.com", "auth.openai.com", "api.openai.com"];

/** Installed by `sandbox/image/Dockerfile`. */
export const BUILT_IN_TOOLS: readonly string[] = ["git", "gh", "Node 22", "Bun", "python3", "psql", "ripgrep", "curl", "unzip", "tmux", "claude", "codex"];
