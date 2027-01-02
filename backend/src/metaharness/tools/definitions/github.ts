import { GithubClientError } from "../../../connections/github/client";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ANY_RUN } from "draft-core/tools";
import { githubClient } from "../../../connections/github/client-instance";
import { defineTool, refuse } from "../tool-registry";
import { callerWorkspaceId } from "./shared";
import { assertWorkspaceAccess } from "../../../auth/workspace-access";
import { isCloudInteractiveRun } from "../../sessions/cloud/github-access";

type GithubConnection = { connection_key: string };

async function activeGithubConnection(client: SupabaseClient, workspaceId: string): Promise<GithubConnection | null> {
  const { data, error } = await client
    .from("connections")
    .select("connection_key")
    .eq("workspace_id", workspaceId)
    .eq("provider", "github")
    .eq("status", "active")
    .maybeSingle();
  if (error) throw new Error("Could not load the workspace GitHub connection");
  if (!data || !/^\d+$/.test(data.connection_key)) return null;
  return data as GithubConnection;
}

/** True when the workspace has an active GitHub connection. A failed lookup counts as false, so it never blocks a launch. */
export async function hasActiveGithubConnection(client: SupabaseClient, workspaceId: string): Promise<boolean> {
  try {
    return (await activeGithubConnection(client, workspaceId)) !== null;
  } catch {
    return false;
  }
}

/** A token is reused while it has this long left, so a long command does not outlive it. */
const HOME_TOKEN_MIN_MS = 30 * 60_000;
const homeTokens = new Map<string, { token: string; expiresAt: string }>();

/**
 * The read and write token Home's computer gets with a command, for the repositories the workspace connected. Null when the
 * person lost access to the workspace or GitHub is not connected, and then the command runs without GitHub.
 */
export async function homeGithubToken(
  client: SupabaseClient,
  owner: { workspaceId: string; userId: string },
  deps = { access: assertWorkspaceAccess, mint: (installationId: string) => githubClient.mintConnectedInstallationToken(installationId) },
): Promise<string | null> {
  if (await deps.access(owner.workspaceId, owner.userId)) return null;
  const connection = await activeGithubConnection(client, owner.workspaceId);
  if (!connection) return null;
  const cached = homeTokens.get(connection.connection_key);
  if (cached && Date.parse(cached.expiresAt) - Date.now() > HOME_TOKEN_MIN_MS) return cached.token;
  const minted = await deps.mint(connection.connection_key);
  homeTokens.set(connection.connection_key, minted);
  return minted.token;
}

export async function listWorkspaceGithubRepos(client: SupabaseClient, workspaceId: string): Promise<string[]> {
  const connection = await activeGithubConnection(client, workspaceId);
  if (!connection) return [];
  return githubClient.listInstallationRepositories(connection.connection_key);
}

/** A repository's branches through the workspace's GitHub app, or null when GitHub is not connected or cannot reach it. */
export async function listWorkspaceGithubBranches(client: SupabaseClient, workspaceId: string, repo: string): Promise<{ defaultBranch: string; branches: string[] } | null> {
  const connection = await activeGithubConnection(client, workspaceId);
  if (!connection) return null;
  try {
    return await githubClient.listRepoBranches(connection.connection_key, repo);
  } catch (error) {
    if (error instanceof GithubClientError && error.kind === "permission") return null;
    throw error;
  }
}

export function createGithubTools(client: SupabaseClient) {
  const credential = defineTool({
    name: "github.credential",
    description: "Get a short-lived GitHub token using this run's repository access.",
    allowedOrigins: ANY_RUN,
    mcp: false,
    modelVisible: false,
    input: z.object({}),
    auditArguments: () => ({}),
    handler: async ({ caller }) => {
      if (caller.origin.kind !== "run") return refuse("not_allowed", "This tool is only available to agent runs.");
      const permission = caller.origin.run.permissions.find((entry) => entry.tool === "github.credential");
      const limits = permission?.limits as { repos?: unknown; access?: unknown } | undefined;
      const repos = limits?.repos;
      const access = limits?.access;
      if (repos === "connected" && access === "read") {
        const connection = await activeGithubConnection(client, callerWorkspaceId(caller));
        if (!connection) return refuse("github_not_connected", "Connect GitHub to this workspace before using repository access.");
        const installed = await githubClient.listInstallationRepositories(connection.connection_key);
        if (installed.length === 0) return refuse("repository_not_installed", "The GitHub connection has no repositories installed.");
        const token = await githubClient.mintScopedInstallationToken(connection.connection_key, { repositories: installed, permissions: { contents: "read" } });
        return { status: "ok", output: token, summary: `Minted a read-only GitHub token for the ${installed.length} connected repositories.` };
      }
      if (repos === "connected") {
        const run = caller.origin.run;
        if (!isCloudInteractiveRun(run) || access !== "write") return refuse("invalid_permission", "This run has no valid GitHub repository scope.");
        const denied = await assertWorkspaceAccess(run.workspaceId, run.onBehalfOf!);
        if (denied && denied.status >= 500) throw new Error("Could not verify workspace access");
        if (denied) return refuse("not_allowed", "The session owner no longer has access to this workspace.");
        const connection = await activeGithubConnection(client, callerWorkspaceId(caller));
        if (!connection) return refuse("github_not_connected", "Connect GitHub to this workspace before using repository access.");
        try {
          const token = await githubClient.mintConnectedInstallationToken(connection.connection_key);
          return { status: "ok", output: token, summary: "Minted a GitHub token with contents and pull-request write access to the connected repositories." };
        } catch (error) {
          if (error instanceof GithubClientError && (error.kind === "permission" || error.kind === "gone")) {
            return refuse("repository_not_installed", "Check the GitHub connection's repository access and contents/pull-request write permissions.");
          }
          throw error;
        }
      }
      if (!Array.isArray(repos) || repos.length === 0 || !repos.every((repo) => typeof repo === "string") || (access !== "read" && access !== "write")) {
        return refuse("invalid_permission", "This routine has no valid GitHub repository scope.");
      }
      const connection = await activeGithubConnection(client, callerWorkspaceId(caller));
      if (!connection) return refuse("github_not_connected", "Connect GitHub to this workspace before using repository access.");
      const installed = await githubClient.listInstallationRepositories(connection.connection_key);
      if (!repos.every((repo) => installed.includes(repo))) {
        return refuse("repository_not_installed", "One or more configured repositories are no longer available to this installation.");
      }
      const token = await githubClient.mintScopedInstallationToken(connection.connection_key, {
        repositories: [...new Set(repos as string[])],
        permissions: access === "read" ? { contents: "read" } : { contents: "write", pull_requests: "write" },
      });
      return {
        status: "ok",
        output: token,
        summary: `Minted a ${access}-only GitHub token for ${(repos as string[]).length} configured repositories.`,
      };
    },
  });
  return [credential];
}
