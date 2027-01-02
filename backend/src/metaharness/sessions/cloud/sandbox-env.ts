import { CLOUD_EGRESS_HOSTS } from "../../../cloud-environments/built-ins";
import { sandboxEnvironmentVars, type SandboxEnvironment } from "../../../cloud-environments/store";
import type { SeedSpec } from "../../../sandbox/host/config";

export { CLOUD_EGRESS_HOSTS };

export interface CloudSandboxEnvInput {
  sessionId: string;
  workspaceId: string;
  runId: string;
  /** The host's token. The host removes it from the agent's environment before the agent starts. */
  runToken: string;
  /** The agent's token. It can call Draft tools but not the host endpoints, so the agent may keep it. */
  mcpToken: string;
  /** The harness's workspace login, under the name the harness reads it by. */
  credential: { envVar: string; secret: string };
  /** What the host fetches. A snapshot carries a short-lived download link, so this value is secret too. */
  seed: SeedSpec;
  network: "restricted" | "open";
  /** The workspace's cloud environment. It holds secrets. */
  environment?: SandboxEnvironment | null;
  /** The deployment's callback URL. Only its origin is the API base. */
  callbackUrl: string;
  supabaseUrl: string;
  /** True when the workspace has GitHub connected, so the agent is told how git and gh get their access. */
  githubConnected?: boolean;
}

/** The environment of a cloud session's sandbox. It holds the run's secrets, so callers must never log it. */
export function cloudSandboxEnv(input: CloudSandboxEnvInput): Record<string, string> {
  const apiBase = new URL(input.callbackUrl).origin;
  const hosts = [...new Set([...CLOUD_EGRESS_HOSTS, new URL(apiBase).hostname, new URL(input.supabaseUrl).hostname])];
  return {
    DRAFT_MODE: "host",
    DRAFT_SESSION_ID: input.sessionId,
    DRAFT_WORKSPACE_ID: input.workspaceId,
    DRAFT_RUN_ID: input.runId,
    DRAFT_RUN_TOKEN: input.runToken,
    DRAFT_API_BASE_URL: apiBase,
    DRAFT_MCP_URL: new URL(`/runs/${input.runId}/mcp`, apiBase).toString(),
    DRAFT_MCP_TOKEN: input.mcpToken,
    [input.credential.envVar]: input.credential.secret,
    DRAFT_SEED: JSON.stringify(input.seed),
    DRAFT_NETWORK: input.network,
    DRAFT_EGRESS_HOSTS: hosts.join(","),
    ...(input.githubConnected ? { DRAFT_GITHUB_ACCESS: "1" } : {}),
    ...sandboxEnvironmentVars(input.environment ?? null),
  };
}
