import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ACTIVE_AGENT_RUN_STATUSES, parseAgentRunId, parseWorkspaceId, type AgentRunSpec } from "draft-core/run-spec";
import { recordError } from "../../../errors/record-error";
import { resolveCredential as resolveHarnessCredential } from "../../../credentials/harness-credential";
import { resolveBaseContextVersionId } from "../../runs/base-context";
import { createAgentRunToken, type AgentRunTokenScope } from "../../runs/run-token";
import type { SandboxDeploymentConfig } from "../../sandbox/config";
import type { SandboxProvider } from "../../sandbox/providers";
import type { SeedSpec } from "../../../sandbox/host/config";
import { buildCloudRunSpec, type CloudRunSpecInput } from "./run-spec";
import { cloudSandboxEnv, type CloudSandboxEnvInput } from "./sandbox-env";
import { SNAPSHOT_DOWNLOAD_TTL_SECONDS, storageSnapshotStore, type SnapshotStore } from "./snapshot-seed";

export const START_FAILED = "start_failed";
const DAY_MS = 24 * 60 * 60 * 1_000;
// The tool gateway refuses an mcp token once its run is no longer active, so its expiry is only a ceiling.
const RUN_TOKEN_TTL_MS: Record<AgentRunTokenScope, number> = { host: DAY_MS, mcp: 30 * DAY_MS };

/** What a cloud session's start and wake need from the deployment and the database. Tests pass fakes. */
export interface CloudSessionDeps {
  client: SupabaseClient;
  provider: SandboxProvider;
  config: SandboxDeploymentConfig;
  /** Signs the run token. It is the sandbox callback secret, which run tokens derive their own key from. */
  tokenSecret: string;
  resolveCredential?: typeof resolveHarnessCredential;
  /** Defaults to the service-role client's storage. */
  snapshots?: SnapshotStore;
  now?: () => number;
  newId?: () => string;
}

/** A session's seed as its row keeps it. A snapshot keeps its object key, since a download link expires. */
export type StoredSeed =
  | { kind: "repo"; gitRemote: string; branch: string }
  | { kind: "snapshot"; storageKey: string }
  | { kind: "routine_run"; routineSessionId: string }
  | { kind: "empty" };

export function snapshotStoreOf(deps: Pick<CloudSessionDeps, "client" | "snapshots">): SnapshotStore {
  return deps.snapshots ?? storageSnapshotStore(deps.client);
}

/** What the host is told to fetch. A snapshot gets a new download link on every launch. */
export async function hostSeedFor(seed: StoredSeed, snapshots: SnapshotStore): Promise<SeedSpec> {
  if (seed.kind === "repo") return { kind: "repo", gitRemote: seed.gitRemote, branch: seed.branch };
  // The host starts both in an empty git folder; a continued run reads its history through Draft's tools.
  if (seed.kind === "routine_run" || seed.kind === "empty") return { kind: "routine_run" };
  return { kind: "snapshot", url: await snapshots.downloadUrl(seed.storageKey, SNAPSHOT_DOWNLOAD_TTL_SECONDS) };
}

/** The spec of a new run of a cloud session. The run reads the workspace's current base context. */
export async function cloudRunSpec(client: SupabaseClient, input: Omit<CloudRunSpecInput, "contextVersionId">): Promise<AgentRunSpec> {
  const contextVersionId = await resolveBaseContextVersionId(client, input.workspaceId);
  return buildCloudRunSpec({ ...input, contextVersionId });
}

type CloudEnvRun = Omit<CloudSandboxEnvInput, "runToken" | "mcpToken" | "callbackUrl" | "supabaseUrl">;

/**
 * The sandbox environment of one run. It mints the run's two tokens, the host's and the agent's, so each run
 * needs its own call. Never log it.
 */
export function cloudRunEnv(run: CloudEnvRun, deps: Pick<CloudSessionDeps, "config" | "tokenSecret" | "now" | "newId">): Record<string, string> {
  const mint = (scope: AgentRunTokenScope) =>
    createAgentRunToken(
      {
        runId: parseAgentRunId(run.runId),
        workspaceId: parseWorkspaceId(run.workspaceId),
        expiresAt: (deps.now ?? Date.now)() + RUN_TOKEN_TTL_MS[scope],
        nonce: (deps.newId ?? randomUUID)(),
        scope,
      },
      deps.tokenSecret,
    );
  return cloudSandboxEnv({
    ...run,
    runToken: mint("host"),
    mcpToken: mint("mcp"),
    callbackUrl: deps.config.callbackUrl,
    supabaseUrl: deps.config.supabaseUrl,
  });
}

/** Marks a run that did not start as failed. Only a run that is still active changes. */
export async function failRun(
  client: SupabaseClient,
  failure: { workspaceId: string; sessionId: string; runId: string; code: string; message: string; now: () => number },
): Promise<void> {
  const { error } = await client
    .from("agent_runs")
    .update({ status: "failed", completed_at: new Date(failure.now()).toISOString(), failure_code: failure.code, failure_detail: failure.message })
    .eq("id", failure.runId)
    .in("status", ACTIVE_AGENT_RUN_STATUSES);
  if (error) {
    await recordError({ client, workspaceId: failure.workspaceId, sessionId: failure.sessionId, agentRunId: failure.runId, operation: "session", code: "run_fail_update_failed", message: "Marking a cloud session's run as failed failed", error });
  }
}

/** Ends a cloud session that cannot run. An ended session is left as it is. */
export async function endCloudSession(
  client: SupabaseClient,
  ending: { workspaceId: string; sessionId: string; reason: string; now: () => number },
): Promise<void> {
  const { error } = await client
    .from("sessions")
    .update({ status: "ended", ended_at: new Date(ending.now()).toISOString(), end_reason: ending.reason, open_approval_count: 0 })
    .eq("id", ending.sessionId)
    .neq("status", "ended");
  const { error: inputError } = await client.from("session_inputs").update({ state: "failed", reason: "session_ended", updated_at: new Date(ending.now()).toISOString() }).eq("session_id", ending.sessionId).in("state", ["queued", "delivering"]);
  if (inputError) await recordError({ client, workspaceId: ending.workspaceId, sessionId: ending.sessionId, operation: "session", code: "input_fail_update_failed", message: "Failing the ended session's inputs failed", error: inputError });
  if (error) {
    await recordError({ client, workspaceId: ending.workspaceId, sessionId: ending.sessionId, operation: "session", code: "session_end_failed", message: "Ending a cloud session failed", error });
  }
}
