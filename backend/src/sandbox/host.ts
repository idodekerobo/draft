// The session host of a cloud session. It runs in a sandbox on Bun, drives the harness, and sleeps the session when idle.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_HARNESS_ID, isHarnessId, requireInteractiveAdapter, type HarnessId } from "draft-core/harnesses";
import { registrationFor } from "draft-core/host/drivers/drivers";
import { loadStates, type HostSessionState } from "draft-core/host/cursor-store";
import { attachLiveSession, type AttachedSession } from "draft-core/host/live-session";
import { installHostServices, ServerError, SessionExpiredError, type HostServices } from "draft-core/host/services";
import type { LiveSession, LiveSessionEventsPage } from "draft-core/live-sessions";
import { runSetupScript, withPackagesError } from "draft-core/host/setup-script";
import { makeUndumpable } from "draft-core/host/undumpable";
import { buildHostServices, loginLeaseUnsafe } from "./host/cloud-services";
import { cloudHostId, isVolumeHome, parseHostConfig, scrubPaneSecrets, seedSecrets, takeCloudEnvironment, type HostConfig } from "./host/config";
import { setUploadSecrets } from "draft-core/host/secret-mask";
import { canSleep } from "./host/idle";
import { hostLog, messageOf, setRedactions } from "./host/log";
import { hostHooksFor } from "./host/harnesses";
import type { HarnessHostHooks } from "./host/harnesses/types";
import { loginCheckpoints } from "./host/login-checkpoint";
import { withStartupRetry } from "./host/retry";
import { liveSeedDeps, prepareWorkspace } from "./host/seed";

/** The workspace on the sandbox volume. HOME is on the same volume, so a sleeping session keeps its conversation. */
const WORKSPACE_PATH = "/data/workspace";
const LOOP_MS = 2_000;
const SETUP_HEARTBEAT_MS = 10_000;

type SessionRow = LiveSession & { native_session_id?: string | null };
type Outcome = "idle" | "terminated" | "ended" | "login_lease_lost";

/** Runs the host until it sleeps, ends or is stopped. Returns the process exit code. */
export async function runHost(env: Record<string, string | undefined>): Promise<number> {
  let terminating = false;
  process.on("SIGTERM", () => {
    terminating = true;
  });

  let config: HostConfig;
  try {
    config = parseHostConfig(env);
  } catch (error) {
    hostLog("error", "config_invalid", { reason: messageOf(error) });
    return 2;
  }
  if (!isVolumeHome(config.home)) {
    hostLog("error", "home_not_on_volume", { home: config.home, expected: "/data" });
    return 1;
  }
  if (process.platform === "linux" && !makeUndumpable()) hostLog("error", "undumpable_failed");
  let cloudSecrets: string[];
  let secretEnv: Record<string, string>;
  try {
    secretEnv = takeCloudEnvironment(env);
    cloudSecrets = Object.values(secretEnv);
  } catch (error) {
    hostLog("error", "config_invalid", { reason: messageOf(error) });
    return 2;
  }
  setUploadSecrets(cloudSecrets);
  setRedactions([config.runToken, ...(config.mcp ? [config.mcp.token] : []), ...seedSecrets(config.seed), ...cloudSecrets]);
  scrubPaneSecrets(env);
  const services = buildHostServices(config);
  installHostServices(services);
  const hostId = cloudHostId(config.sessionId);
  const base = `workspaces/${config.workspaceId}/live-sessions/${config.sessionId}`;

  let row: SessionRow;
  try {
    const page = await withStartupRetry(() => services.fetchServerJSON<LiveSessionEventsPage>(`${base}/events?after=0&limit=1`), {
      onRetry: retryLog("session_load"),
    });
    row = page.session;
  } catch (error) {
    hostLog("error", "session_load_failed", { reason: messageOf(error) });
    await endSession(services, base, hostId, "host_failed");
    return 1;
  }
  if (row.status === "ended") {
    hostLog("info", "session_already_ended", { endReason: row.end_reason ?? null });
    return 0;
  }

  const harness = row.harness ?? DEFAULT_HARNESS_ID;
  if (!isHarnessId(harness)) {
    hostLog("error", "harness_unsupported", { harness });
    await endSession(services, base, hostId, "launch_failed");
    return 1;
  }

  const hooks = hostHooksFor(harness);
  if (!hooks) {
    hostLog("error", "harness_unsupported", { harness });
    await endSession(services, base, hostId, "launch_failed");
    return 1;
  }

  try {
    const prepared = await prepareWorkspace(config.seed, WORKSPACE_PATH, liveSeedDeps());
    hostLog("info", "workspace_ready", { path: WORKSPACE_PATH, seeded: prepared === "prepared" });
  } catch (error) {
    hostLog("error", "seed_failed", { reason: messageOf(error) });
    await endSession(services, base, hostId, "seed_failed");
    return 1;
  }

  try {
    await withStartupRetry(() => services.fetchServer(`${base}/heartbeat`, { method: "POST", body: JSON.stringify({ hostId }) }), {
      onRetry: retryLog("first_heartbeat"),
    });
  } catch (error) {
    hostLog("error", "heartbeat_failed", { reason: messageOf(error) });
    await endSession(services, base, hostId, "host_failed");
    return 1;
  }

  const setupScript = env.DRAFT_SETUP_SCRIPT ?? "";
  delete env.DRAFT_SETUP_SCRIPT;
  env.DRAFT_SECRET_NAMES = Object.keys(secretEnv).join(",");
  // Setup can take minutes, and a host that sends no heartbeat is taken for dead.
  const beat = setInterval(() => void services.fetchServer(`${base}/heartbeat`, { method: "POST", body: JSON.stringify({ hostId }) }).catch(() => {}), SETUP_HEARTBEAT_MS);
  try {
    const setup = withPackagesError(await runSetupScript({ script: setupScript, home: config.home, secrets: secretEnv, remember: true }), env);
    hostLog("info", "setup_script", { status: setup.status });
    if (setup.status === "failed") {
      env.DRAFT_SETUP_FAILED = "1";
      writeSetupLog(config.home, setup.tail);
      await services.fetchServer(`${base}/host/setup-failed`, { method: "POST", body: JSON.stringify({ hostId, exitCode: setup.exitCode, timedOut: setup.timedOut, tail: setup.tail }) });
    }
  } catch (error) {
    // The session starts without the tools rather than not at all.
    env.DRAFT_SETUP_FAILED = "1";
    hostLog("error", "setup_failed", { reason: messageOf(error) });
  } finally {
    clearInterval(beat);
  }

  // The harness's files are written on every start, since each run has its own MCP URL and the login may have been refreshed.
  try {
    const prepared = hooks.prepare({ config, env });
    setRedactions([config.runToken, ...(config.mcp ? [config.mcp.token] : []), ...seedSecrets(config.seed), ...cloudSecrets, ...prepared.redactions]);
  } catch (error) {
    hostLog("error", "harness_prepare_failed", { reason: messageOf(error) });
    await endSession(services, base, hostId, "launch_failed");
    return 1;
  }
  const login = loginCheckpoints(services, base, hostId, hooks.readLogin ? () => hooks.readLogin!(config.home) : null);

  const saved = loadStates().find((state) => state.sessionId === config.sessionId && !state.ended);
  // A session that ran before but whose volume lost its state is resumed from the backup, when the harness keeps one.
  const restored = !saved && row.native_session_id && hooks.restoreSession ? await restoreSessionFiles(hooks, services, base, hostId, config.home, row.native_session_id) : false;
  const mode: "resume" | "launch" = saved || restored ? "resume" : "launch";
  let attached: Awaited<ReturnType<typeof attachLiveSession>>;
  try {
    attached = await attachLiveSession(saved ?? freshState(config, row, harness), mode);
  } catch (error) {
    hostLog("error", "attach_failed", { mode, reason: messageOf(error) });
    await endSession(services, base, hostId, mode === "resume" ? "resume_failed" : "launch_failed");
    return 1;
  }
  if (!attached.ok) {
    hostLog("error", "attach_refused", { mode, reason: attached.error });
    await endSession(services, base, hostId, mode === "resume" ? "resume_failed" : "launch_failed");
    return 1;
  }
  hostLog("info", "session_attached", { mode, harness });

  for (;;) {
    let outcome: Outcome;
    try {
      outcome = await waitForOutcome(attached.session, () => terminating, { login, leased: !!hooks.readLogin });
    } catch (error) {
      hostLog("error", "host_loop_failed", { reason: messageOf(error) });
      await endSession(services, base, hostId, "host_failed");
      return 1;
    }
    if (outcome === "ended") {
      hostLog("info", "session_stopped");
      return 0;
    }

    let flushed: boolean;
    try {
      // The harness is stopped before the final login is read, so it cannot refresh the login after the read.
      flushed = await attached.session.retire();
      if (!flushed) hostLog("error", "flush_incomplete");
    } catch (error) {
      flushed = false;
      hostLog("error", "flush_failed", { reason: messageOf(error) });
    }
    // Another run may hold the login now, so this host neither sends its login nor asks to sleep.
    if (outcome === "login_lease_lost") {
      hostLog("error", "login_lease_lost", { reason: "another run holds the harness login, or the heartbeats went quiet" });
      return 1;
    }
    const slept = await requestSleep(services, base, hostId, outcome, { terminating: () => terminating, extraBody: login.forSleep });
    if (slept !== "inputs_pending" || terminating) return flushed ? 0 : 1;
    // A message arrived while the host was stopping: attach again and deliver it.
    const resumeFrom = loadStates().find((state) => state.sessionId === config.sessionId && !state.ended);
    const again = resumeFrom ? await attachLiveSession(resumeFrom, "resume").catch((error: unknown) => ({ ok: false as const, error: messageOf(error) })) : null;
    if (!again || !again.ok) {
      hostLog("error", "reattach_failed", { reason: again && !again.ok ? again.error : "no_saved_state" });
      await endSession(services, base, hostId, "resume_failed");
      return 1;
    }
    attached = again;
    hostLog("info", "session_reattached", { reason: "inputs_pending" });
  }
}

async function restoreSessionFiles(hooks: HarnessHostHooks, services: HostServices, base: string, hostId: string, home: string, nativeSessionId: string): Promise<boolean> {
  try {
    const restored = await hooks.restoreSession!({ services, base, hostId, home, nativeSessionId });
    hostLog("info", restored ? "session_restored" : "session_backup_missing");
    return restored;
  } catch (error) {
    hostLog("error", "session_restore_failed", { reason: messageOf(error) });
    return false;
  }
}

function writeSetupLog(home: string, tail: string): void {
  try {
    mkdirSync(join(home, ".draft"), { recursive: true });
    writeFileSync(join(home, ".draft", "setup.log"), tail);
  } catch (error) {
    hostLog("error", "setup_log_failed", { reason: messageOf(error) });
  }
}

/** A session that has never run here starts from its server row. */
function freshState(config: HostConfig, row: SessionRow, harness: HarnessId): HostSessionState {
  return {
    sessionId: config.sessionId,
    workspaceId: config.workspaceId,
    hostId: cloudHostId(config.sessionId),
    nativeSessionId: row.native_session_id || registrationFor(requireInteractiveAdapter(harness).id).launcher.newNativeSessionId(),
    folderPath: WORKSPACE_PATH,
    harness,
    adapterId: row.adapter_id ?? requireInteractiveAdapter(harness).id,
    cursors: {},
    rawUploads: {},
    ended: false,
    model: row.model ?? null,
    reasoningEffort: row.reasoning_effort ?? null,
    ...(row.permission_mode ? { initialPermissionMode: row.permission_mode } : {}),
    ...(row.approval_mode ? { initialApprovalMode: row.approval_mode } : {}),
  };
}

async function waitForOutcome(session: AttachedSession, terminating: () => boolean, leased: { login: { tick(): Promise<void> }; leased: boolean }): Promise<Outcome> {
  for (;;) {
    if (session.hasEnded()) return "ended";
    if (terminating()) return "terminated";
    if (leased.leased && loginLeaseUnsafe(Date.now())) return "login_lease_lost";
    await leased.login.tick();
    const activity = await session.activity();
    if (canSleep({ now: Date.now(), ...activity })) return "idle";
    await sleep(LOOP_MS);
  }
}

/** How long one sleep request may take before it is abandoned and asked again. */
export const SLEEP_REQUEST_TIMEOUT_MS = 15_000;
const SLEEP_RETRY_FIRST_MS = 2_000;
const SLEEP_RETRY_MAX_MS = 60_000;

export interface SleepRequestOptions {
  terminating: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  timeoutMs?: number;
  /** Fields added to the request, read again on each attempt. The backend ignores fields it does not know. */
  extraBody?: () => Record<string, unknown>;
}

/**
 * Asks the backend to put this session to sleep, and keeps asking until it answers. The answer decides what the host does:
 * `slept` (the sleep committed, so the host exits even if a later input wakes the session), `inputs_pending` (reattach and
 * deliver it), or `gone` (the session ended or this run is no longer its run, so the host exits). A request that times out
 * or fails to reach the backend is not an answer: the sleep may or may not have committed, so the host stays up and asks
 * again with backoff. The request is safe to repeat, since the backend answers a run that already slept the same way.
 */
export async function requestSleep(
  services: HostServices,
  base: string,
  hostId: string,
  outcome: Outcome,
  options: SleepRequestOptions,
): Promise<"slept" | "inputs_pending" | "gone" | "terminated" | "failed"> {
  const sleepFor = options.sleep ?? sleep;
  const random = options.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    try {
      await services.fetchServer(`${base}/host/sleep`, { method: "POST", body: JSON.stringify({ hostId, ...(options.extraBody?.() ?? {}) }), signal: AbortSignal.timeout(options.timeoutMs ?? SLEEP_REQUEST_TIMEOUT_MS) });
      hostLog("info", "session_sleeping", { outcome, attempts: attempt });
      return "slept";
    } catch (error) {
      if (error instanceof ServerError && error.code === "inputs_pending") {
        hostLog("info", "sleep_refused", { reason: "inputs_pending" });
        return "inputs_pending";
      }
      if (error instanceof ServerError && ["session_ended", "session_changed", "session_sleeping"].includes(error.code)) {
        hostLog("info", "sleep_not_needed", { reason: error.code });
        return "gone";
      }
      // A rejected run token cannot recover by asking again.
      if (error instanceof SessionExpiredError) {
        hostLog("error", "sleep_failed", { reason: "run_token_rejected" });
        return "failed";
      }
      if (options.terminating()) return "terminated";
      const ceiling = Math.min(SLEEP_RETRY_MAX_MS, SLEEP_RETRY_FIRST_MS * 2 ** Math.min(attempt - 1, 5));
      const delay = Math.round(ceiling / 2 + (random() * ceiling) / 2);
      hostLog("error", "sleep_retry", { attempt, retryInMs: delay, reason: messageOf(error) });
      await sleepFor(delay);
      if (options.terminating()) return "terminated";
    }
  }
}

async function endSession(services: HostServices, base: string, hostId: string, reason: string): Promise<void> {
  try {
    await services.fetchServer(`${base}/end`, { method: "POST", body: JSON.stringify({ hostId, reason }) });
  } catch (error) {
    hostLog("error", "end_failed", { requestedReason: reason, reason: messageOf(error) });
  }
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const retryLog = (step: string) => (retry: number, error: unknown) => hostLog("info", "startup_retry", { step, retry, reason: messageOf(error) });

if (import.meta.main) {
  runHost(process.env).then(
    (code) => process.exit(code),
    (error) => {
      hostLog("error", "host_crashed", { reason: messageOf(error) });
      process.exit(1);
    },
  );
}
