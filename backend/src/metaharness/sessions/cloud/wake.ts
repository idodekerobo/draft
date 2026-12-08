import { randomUUID } from "node:crypto";
import { isHarnessId } from "draft-core/harnesses";
import { cloudHostId } from "../../../auth/with-host-auth";
import { ACTIVE_AGENT_RUN_STATUSES, networkOf } from "draft-core/run-spec";
import { resolveCredential as resolveHarnessCredential } from "../../../credentials/harness-credential";
import { recordError } from "../../../errors/record-error";
import { createAgentRun, specFromRow } from "../../runs/agent-run-store";
import type { SandboxRef, VolumeRef } from "../../sandbox/providers";
import type { ErrorOperation } from "../../../types/enums";
import type { AgentRunRow, SessionRow } from "../../../types/tables";
import { reserveCloudCredential } from "./harness-credentials";
import { SANDBOX_UNAVAILABLE, isTransientProviderFailure } from "./provider-failure";
import { START_FAILED, cloudRunEnv, cloudRunSpec, endCloudSession, failRun, hostSeedFor, snapshotStoreOf, type CloudSessionDeps, type StoredSeed } from "./launch";
import { parseGitHubRemote } from "./parse-start";
import { failUndeliveredInputs } from "./undelivered-inputs";
import { hasActiveGithubConnection } from "../../tools/definitions/github";
import { loadCloudEnvironmentForRun, type ResolvedCloudEnvironment } from "../../../cloud-environments/store";
import { CloudEnvironmentError } from "../../../cloud-environments/validate";
import type { SeedSpec } from "../../../sandbox/host/config";

/**
 * After this many failed runs in a row, Draft stops waking the session. One that never slept is ended; one that has slept
 * keeps its history and sleeps, and its waiting messages fail so the sender can resend.
 */
export const RESTART_LIMIT = 3;
const RUNS_SCANNED_PER_LIMIT = 10;
/** Failures that say nothing about the session itself: no usable login, a login another run is using, or no machine to be had. */
/** What a person sees when a wake is refused because of the harness login. The queued messages are kept and send once it is fixed. */
const WAKE_REFUSALS: Readonly<Record<string, string>> = {
  claude_not_connected: "Claude's login is not connected, so this session cannot wake. A workspace admin needs to reconnect it. Your messages are saved and will send afterward.",
  codex_not_connected: "Codex's login is not connected or stopped working, so this session cannot wake. A workspace admin needs to reconnect it. Your messages are saved and will send afterward.",
  login_owner_only: "Only the person who saved the workspace's Codex login can wake this session. Your messages are saved.",
  login_in_use: "The workspace's Codex login is in use by another run. Your messages are saved and will send when it is free.",
  cloud_environment_unavailable: "This session's cloud environment was deleted, so it cannot wake. Start a new session to continue.",
};

const NOT_COUNTED_FAILURES: ReadonlySet<string> = new Set(["claude_not_connected", "codex_not_connected", "login_in_use", "login_owner_only", SANDBOX_UNAVAILABLE]);

export interface WakeCloudSessionInput {
  workspaceId: string;
  sessionId: string;
}

export type WakeCloudSessionOutcome = { status: "woken"; runId: string } | { status: "not_claimed" } | { status: "ended" } | { status: "failed" };

interface WakeFailure {
  operation: ErrorOperation;
  code: string;
  message: string;
  cause?: unknown;
  /** A refusal (no login, or a login in use) marks the run and session but records no error row. */
  refusal?: boolean;
}

/**
 * Starts a new run of a sleeping cloud session. Only the claim winner starts one. A machine still on the volume is
 * replaced, since a machine keeps the environment, and so the run token, it was created with.
 */
export type BegunCloudWake = { status: "claimed"; launch: Promise<WakeCloudSessionOutcome> } | { status: "failed" | "not_claimed" };

export async function beginCloudSessionWake(input: WakeCloudSessionInput, deps: CloudSessionDeps): Promise<BegunCloudWake> {
  const runId = (deps.newId ?? randomUUID)();
  const { data: claimed, error } = await deps.client.rpc("claim_cloud_session_wake", { p_session_id: input.sessionId, p_workspace_id: input.workspaceId, p_run_id: runId });
  if (error) {
    await recordError({ client: deps.client, workspaceId: input.workspaceId, sessionId: input.sessionId, operation: "session", code: "wake_claim_failed", message: "Claiming a sleeping session failed", error });
    return { status: "failed" };
  }
  if (claimed !== true) return { status: "not_claimed" };
  return { status: "claimed", launch: launchClaimedCloudSession(input, deps, runId) };
}

export async function wakeCloudSession(input: WakeCloudSessionInput, deps: CloudSessionDeps): Promise<WakeCloudSessionOutcome> {
  const begun = await beginCloudSessionWake(input, deps);
  return begun.status === "claimed" ? begun.launch : begun;
}

async function launchClaimedCloudSession(input: WakeCloudSessionInput, deps: CloudSessionDeps, runId: string): Promise<WakeCloudSessionOutcome> {
  const { client, provider } = deps;
  const { workspaceId, sessionId } = input;
  const now = deps.now ?? Date.now;
  const resolveCredential = deps.resolveCredential ?? resolveHarnessCredential;
  let runCreated = false;
  let created: SandboxRef | null = null;

  // The session is already claimed, so every failure puts it back to sleeping. Only this wake's machine is removed.
  const abandon = async (failure: WakeFailure): Promise<WakeCloudSessionOutcome> => {
    const agentRunId = runCreated ? runId : null;
    if (!failure.refusal) {
      await recordError({ client, workspaceId, sessionId, agentRunId, operation: failure.operation, code: failure.code, message: failure.message, error: failure.cause });
    }
    if (created) {
      try {
        await provider.destroyMachine(created);
      } catch (cause) {
        await recordError({ client, workspaceId, sessionId, agentRunId, operation: "execution", code: "sandbox_destroy_failed", message: "Removing the machine of a failed wake failed", error: cause });
      }
    }
    if (runCreated) await failRun(client, { workspaceId, sessionId, runId, code: failure.code, message: failure.message, now });
    // A refused wake leaves messages queued, so the session says why. One note per half hour, however many messages arrive.
    if (WAKE_REFUSALS[failure.code]) {
      await client.rpc("append_session_events", {
        p_session_id: sessionId, p_workspace_id: workspaceId, p_host_id: cloudHostId(sessionId),
        p_events: [{ source_id: `wake-refused:${failure.code}:${Math.floor(now() / 1_800_000)}`, kind: "session_note", payload: { text: WAKE_REFUSALS[failure.code] } }],
      }).then(() => undefined, () => undefined);
    }
    await restoreSleep(agentRunId, failure.code !== "stale_wake");
    return { status: "failed" };
  };

  // The refusal note above sets the session live, so live counts too. This wake's machine is gone, so it cannot be live.
  const restoreSleep = async (agentRunId: string | null, expectMatch: boolean) => {
    const { data, error } = await client.from("sessions").update({ status: "sleeping" }).eq("id", sessionId).in("status", ["starting", "live"]).eq("wake_run_id", runId).select("id").maybeSingle();
    if (error || (expectMatch && !data)) {
      await recordError({ client, workspaceId, sessionId, agentRunId, operation: "session", code: "session_sleep_restore_failed", message: "Returning a cloud session to sleeping after a failed wake failed", error: error ?? new Error("The session was no longer this wake's") });
    }
  };

  const ownsWake = async () => {
    const { data, error } = await client.from("sessions").select("status, deleted_at, wake_run_id").eq("id", sessionId).maybeSingle();
    if (error) throw error;
    return data && !data.deleted_at && ["starting", "live"].includes(data.status) && data.wake_run_id === runId;
  };
  const staleWake = () => abandon({ operation: "session", code: "stale_wake", message: "The wake attempt is no longer active", refusal: true });

  const { data: session, error: sessionError } = await client.from("sessions").select("*").eq("id", sessionId).eq("workspace_id", workspaceId).maybeSingle<SessionRow>();
  if (sessionError || !session) {
    return abandon({ operation: "session", code: "wake_session_lookup_failed", message: "Reading a sleeping cloud session failed", cause: sessionError });
  }

  // A refused wake never made a machine and says nothing about the sandbox, and a wake the provider could not serve says
  // nothing about the session, so neither counts toward the limit. Runs with no failure code count.
  const { data: recent, error: recentError } = await client
    .from("agent_runs")
    .select("*")
    .eq("session_id", sessionId)
    .eq("workspace_id", workspaceId)
    .order("created_at", { ascending: false })
    .limit(RESTART_LIMIT * RUNS_SCANNED_PER_LIMIT);
  if (recentError) return abandon({ operation: "session", code: "wake_run_lookup_failed", message: "Reading the runs of a sleeping cloud session failed", cause: recentError });
  const runs = ((recent ?? []) as AgentRunRow[]).filter((run) => !NOT_COUNTED_FAILURES.has(run.failure_code ?? "")).slice(0, RESTART_LIMIT);
  // A resume gives the session a fresh limit: failures before it do not count. The last run still sets the spec.
  const resumedAt = session.resumed_at ? Date.parse(session.resumed_at) : null;
  const counted = resumedAt === null ? runs : runs.filter((run) => Date.parse(run.created_at) > resumedAt);
  if (counted.length === RESTART_LIMIT && counted.every((run) => run.status === "failed")) {
    const { data: slept, error: historyError } = await client.from("agent_runs").select("id").eq("session_id", sessionId).not("sleep_committed_at", "is", null).limit(1);
    if (historyError) return abandon({ operation: "session", code: "wake_history_lookup_failed", message: "Reading whether a cloud session has slept before failed", cause: historyError });
    if ((slept ?? []).length > 0) {
      try {
        await failUndeliveredInputs(client, { workspaceId, sessionId }, "wake_failed");
      } catch (cause) {
        await recordError({ client, workspaceId, sessionId, operation: "session", code: "wake_inputs_failed", message: "Failing the waiting messages of a cloud session that could not wake failed", error: cause });
      }
      await restoreSleep(null, true);
      await recordError({ client, workspaceId, sessionId, operation: "session", code: "restart_limit_reached", message: `A cloud session failed its last ${RESTART_LIMIT} runs, so it was left sleeping and its waiting messages failed` });
      return { status: "failed" };
    }
    await endCloudSession(client, { workspaceId, sessionId, reason: START_FAILED, now });
    const { error: inputsError } = await client
      .from("session_inputs")
      .update({ state: "failed", reason: "session_ended", updated_at: new Date(now()).toISOString() })
      .eq("session_id", sessionId)
      .eq("state", "queued");
    if (inputsError) {
      await recordError({ client, workspaceId, sessionId, operation: "session", code: "wake_inputs_failed", message: "Failing the queued messages of an ended cloud session failed", error: inputsError });
    }
    await recordError({ client, workspaceId, sessionId, operation: "session", code: "restart_limit_reached", message: `A cloud session failed its last ${RESTART_LIMIT} runs, so it was ended` });
    return { status: "ended" };
  }

  const latest = runs[0];
  if (!latest) return abandon({ operation: "session", code: "wake_run_missing", message: "The sleeping session has no earlier run to wake from" });
  const seed = storedSeedOf(session);
  if (!seed) return abandon({ operation: "session", code: "session_seed_invalid", message: "The sleeping session has no seed to wake from" });
  const repo = seed.kind === "repo" ? (parseGitHubRemote(seed.gitRemote)?.repo ?? null) : null;

  if (!isHarnessId(session.harness)) return abandon({ operation: "session", code: "session_harness_invalid", message: "The sleeping session's agent is not supported" });
  const harness = session.harness;
  let network: "restricted" | "open";
  try {
    network = networkOf(specFromRow(latest).computer);
  } catch (cause) {
    return abandon({ operation: "session", code: "run_spec_failed", message: "Reading the spec of the session's last run failed", cause });
  }

  try {
    const spec = await cloudRunSpec(client, {
      runId,
      workspaceId,
      ownerUserId: session.owner_user_id,
      model: session.model,
      reasoningEffort: session.reasoning_effort,
      network,
      repo,
      harness,
    });
    await createAgentRun(client, { spec, idempotencyKey: `cloud-session:${sessionId}:${runId}`, status: "preparing", sessionId });
    runCreated = true;
  } catch (cause) {
    return abandon({ operation: "session", code: "run_create_failed", message: "Creating the run of a woken cloud session failed", cause });
  }

  // Read again on every wake, so changed variables and destinations apply. A deleted environment never falls back to none.
  let cloudEnvironment: ResolvedCloudEnvironment | null = null;
  if (session.cloud_environment_id) {
    try {
      cloudEnvironment = await loadCloudEnvironmentForRun(client, workspaceId, session.cloud_environment_id);
    } catch (cause) {
      if (cause instanceof CloudEnvironmentError && cause.code === "not_found") return abandon({ operation: "session", code: "cloud_environment_unavailable", message: cause.message, refusal: true });
      return abandon({ operation: "session", code: "cloud_environment_unavailable", message: "Reading the cloud environment of a waking session failed", cause });
    }
  }

  const reserved = await reserveCloudCredential(client, workspaceId, harness, runId, session.owner_user_id, resolveCredential);
  if (!reserved.ok) {
    if (reserved.kind === "unsupported") return abandon({ operation: "session", code: "harness_not_supported", message: "The session's harness cannot run in the cloud", cause: new Error(harness) });
    return abandon({ operation: "session", code: reserved.code, message: reserved.message, cause: reserved.cause, ...(reserved.kind === "not_connected" || reserved.kind === "busy" || reserved.kind === "owner_only" ? { refusal: true } : {}) });
  }
  const credential = { envVar: reserved.envVar, secret: reserved.secret };

  // The first link has expired. The host downloads this one only when the workspace is missing from the volume.
  let hostSeed: SeedSpec;
  try {
    hostSeed = await hostSeedFor(seed, snapshotStoreOf(deps));
  } catch (cause) {
    return abandon({ operation: "session", code: "snapshot_link_failed", message: "Creating the download link of the folder snapshot failed", cause });
  }

  if (!await ownsWake()) return staleWake();
  const volume = volumeOf(session.sandbox_volume);
  if (!volume) return abandon({ operation: "session", code: "sandbox_volume_missing", message: "The sleeping session has no sandbox volume to wake on" });

  try {
    if (latest.sandbox_machine_id) {
      const previous: SandboxRef = { provider: volume.provider, machine: latest.sandbox_machine_id, volume };
      const state = await provider.status(previous);
      if (state === "running") {
        await recordError({ client, workspaceId, sessionId, agentRunId: runId, operation: "execution", code: "sandbox_running_on_wake", message: "The machine of a sleeping session was still running, so the wake replaced it" });
      }
      if (state !== "missing") await provider.destroyMachine(previous);
    }
  } catch (cause) {
    return abandon({ operation: "execution", code: "sandbox_replace_failed", message: "Removing the old machine of a sleeping session failed", cause });
  }

  let machine: SandboxRef;
  try {
    const env = cloudRunEnv({ sessionId, workspaceId, runId, credential, seed: hostSeed, githubConnected: await hasActiveGithubConnection(deps.client, workspaceId), network, cloudEnvironment }, deps);
    machine = await provider.create({ runId, env, metadata: { session_id: sessionId, run_id: runId, kind: "cloud_session" }, volume: { existing: volume } });
  } catch (cause) {
    return abandon({ operation: "execution", code: isTransientProviderFailure(cause) ? SANDBOX_UNAVAILABLE : "sandbox_create_failed", message: "Creating the machine of a woken cloud session failed", cause });
  }
  created = machine;

  try {
    const { error } = await client.from("agent_runs").update({ sandbox_machine_id: machine.machine }).eq("id", runId);
    if (error) throw error;
  } catch (cause) {
    return abandon({ operation: "session", code: "sandbox_record_failed", message: "Saving the machine of a woken cloud session failed", cause });
  }

  if (!await ownsWake()) return staleWake();
  try {
    await provider.start(machine);
  } catch (cause) {
    return abandon({ operation: "execution", code: isTransientProviderFailure(cause) ? SANDBOX_UNAVAILABLE : "sandbox_start_failed", message: "Starting the machine of a woken cloud session failed", cause });
  }

  if (!await ownsWake()) return staleWake();
  const { error: runningError } = await client
    .from("agent_runs")
    .update({ status: "running", started_at: new Date(now()).toISOString() })
    .eq("id", runId)
    .in("status", ACTIVE_AGENT_RUN_STATUSES);
  if (runningError) {
    return abandon({ operation: "session", code: "run_start_failed", message: "Marking the run of a woken cloud session as running failed", cause: runningError });
  }
  if (!await ownsWake()) return staleWake();
  return { status: "woken", runId };
}

/** The seed a session was started from, read back from its row. Null when the row has none. */
function storedSeedOf(session: SessionRow): StoredSeed | null {
  const seed = session.seed as { kind?: unknown; branch?: unknown; storageKey?: unknown; routineSessionId?: unknown } | null;
  if (seed?.kind === "snapshot") return typeof seed.storageKey === "string" ? { kind: "snapshot", storageKey: seed.storageKey } : null;
  if (seed?.kind === "empty") return { kind: "empty" };
  if (seed?.kind === "routine_run") return typeof seed.routineSessionId === "string" ? { kind: "routine_run", routineSessionId: seed.routineSessionId } : null;
  if (!session.git_remote || seed?.kind !== "repo" || typeof seed.branch !== "string") return null;
  return { kind: "repo", gitRemote: session.git_remote, branch: seed.branch };
}

/** The sandbox volume the session's first run created, read back from its row. */
function volumeOf(value: unknown): VolumeRef | null {
  if (typeof value !== "object" || value === null) return null;
  const { provider, id, region } = value as Record<string, unknown>;
  return typeof provider === "string" && typeof id === "string" && typeof region === "string" ? { provider, id, region } : null;
}
