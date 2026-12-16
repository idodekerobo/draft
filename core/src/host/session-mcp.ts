import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { SessionMcpConnection } from "./drivers/harness-driver";

type McpConfigFile = {
  mcpServers?: Record<string, unknown>;
  projects?: Record<string, { mcpServers?: Record<string, unknown> }>;
};

// A file we cannot read is not evidence of a collision, and Draft's server name holds a UUID.
function readConfig(path: string): McpConfigFile {
  if (!existsSync(path)) return {};
  try {
    return (JSON.parse(readFileSync(path, "utf8")) as McpConfigFile | null) ?? {};
  } catch {
    console.warn(`[session-mcp] could not parse ${path}; attaching Draft tools anyway`);
    return {};
  }
}

export function claudeMcpNameAvailable(name: string, folderPath: string, userServers?: Record<string, unknown>): boolean {
  const user = userServers ? {} : readConfig(join(homedir(), ".claude.json"));
  const scopes = [
    userServers ?? user.mcpServers,
    user.projects?.[folderPath]?.mcpServers,
    readConfig(join(folderPath, ".mcp.json")).mcpServers,
  ];
  return !scopes.some((servers) => servers && Object.hasOwn(servers, name));
}

export function codexSessionMcpConfig(mcp: SessionMcpConnection, effective: Record<string, unknown>): Record<string, unknown> | null {
  const servers = effective.mcp_servers;
  if (servers && typeof servers === "object" && Object.hasOwn(servers, mcp.serverName)) return null;
  return { [`mcp_servers.${mcp.serverName}`]: { url: mcp.url, bearer_token_env_var: mcp.tokenEnvVar, required: false } };
}
