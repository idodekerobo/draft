import type { AgentRunSpec } from "draft-core/run-spec";
import type { AnyDraftToolPermission } from "draft-core/tools";

export function isCloudInteractiveRun(run: AgentRunSpec): boolean {
  return run.kind === "interactive" && run.execution.target.type === "sandbox" && typeof run.onBehalfOf === "string";
}

export const cloudGithubPermission = (): AnyDraftToolPermission => ({
  tool: "github.credential", limits: { repos: "connected", access: "write" },
});

// Runs created before this policy still use the current connection, without rewriting their history.
export function withCloudGithubAccess(run: AgentRunSpec): AgentRunSpec {
  if (!isCloudInteractiveRun(run)) return run;
  return { ...run, permissions: [...run.permissions.filter((p) => p.tool !== "github.credential"), cloudGithubPermission()] };
}
