import { reportSessionFailure, flushSessionFailures } from "./failures";
import { SESSION_FAILURES, type SessionFailureCode } from "../session-failure";
import { createHash } from "node:crypto";
import { paneIsAlive, tmuxSessionName } from "./launch";
import { existsSync, statSync } from "fs";
import { basename, resolve } from "path";
import { hostname } from "os";
import { DEFAULT_HARNESS_ID, harnessModes, getAdapter, interactiveAdapterFor, isEffortFor, isHarnessId, isKnownModel, requireInteractiveAdapter, type AdapterDefinition } from "../harnesses";
import { SIGNAL_EVENTS, validateSessionMessage, type LiveSession, type LiveSessionEventsPage } from "../live-sessions";
import { hostServices, ServerError } from "./services";
import type { HostEvent } from "./approvals";
import { deleteState, loadStates, saveState, saveRetiredState, loadRetiredStates, deleteRetiredState, type HostSessionState } from "./cursor-store";
import { registrationFor } from "./drivers/drivers";
import { gitRemote } from "./git-remote";
import { hostFailureAction } from "./host-failure";
import { startHeartbeat } from "./heartbeat";
import { InputWake } from "./input-wake";
import { FailureStreaks } from "./failure-streaks";
import { trace } from "../latency-trace";
import { SessionTopics } from "./session-topics";
import { LaunchError, type HarnessDriver, type HostInput } from "./drivers/harness-driver";

const PANE_WATCH_MS = 2_000;

export type StartLiveSessionResult = { ok: true; sessionId: string } | { ok: false; error: string; sessionId?: string };

/** A session this machine runs for a server row that already exists (a cloud session). */
export interface AttachedSession {
  hasEnded(): boolean;
  activity(): Promise<SessionActivity>;
  /** Stops the passes, then forwards what is left. True when all of it reached the server. */
  retire(): Promise<boolean>;
}

/** What a host reads to decide whether its session can sleep. */
export interface SessionActivity {
  turnRunning: boolean;
  /** Ms since epoch of the last pass that found an input from the server. */
  lastInputAt: number;
  /** Ms since epoch each permission request still open was asked. */
  openApprovalsSince: number[];
  /** Inputs the last answer from the server held, queued or being delivered. */
  pendingInputs: number;
  /** Ms since epoch of the last answer from the server, or 0 when none came yet. */
  inputsCheckedAt: number;
  /** Finished turns not yet reported to the server. */
  unreportedTurns: number;
}

const running = new Map<string, SessionHost>();
/** A heartbeat or input poll that takes longer fails, so the next one starts on a fresh connection. */
const HOST_REQUEST_TIMEOUT_MS = 15_000;
/** Work the host tries again by itself. A short failure here fixes itself, so only a lasting one is reported. */
const SELF_RETRYING = new Set(["heartbeat", "fetching inputs", "forwarding", "posting codex lines"]);
const lifecycle = new Map<string, Promise<unknown>>();
const finalizations = new Map<string, Promise<unknown>>();

async function serializeSession<T>(id: string, action: () => Promise<T>, queue = lifecycle): Promise<T> {
  const previous = queue.get(id) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(action);
  queue.set(id, next);
  try { return await next; }
  finally { if (queue.get(id) === next) queue.delete(id); }
}

/** Keeps one session alive on this computer: heartbeat, inputs, posting. The driver does what is specific to the harness. */
class SessionHost {
  private readonly driver: HarnessDriver;
  private stopHeartbeat: (() => void) | null = null;
  private successor: HostSessionState | null = null;
  private endReason = "exited";
  private terminalFailure: SessionFailureCode = "host_exited";
  private terminalError: unknown;
  private readonly reportedFailures = new Set<SessionFailureCode>();
  private readonly streaks = new FailureStreaks();
  private uploading = false;
  private uploadWanted = false;
  private watcher: ReturnType<typeof setTimeout> | null = null;
  private stepping = false;
  private wakePending = false;
  private readonly topics: SessionTopics;
  private readonly inputWake = new InputWake(undefined, undefined, () => hostServices().realtime.connected());
  private inputFailureSince: number | null = null;
  private inputFailureLogged = false;
  /** The last list from the server. Passes between fetches reuse it; each delivery still claims its input first. */
  private pending: HostInput[] = [];
  private finished = false;
  private retiring = false;
  private lastInputAt = Date.now();
  private inputsCheckedAt = 0;
  private readonly openSince = new Map<string, number>();
  private readonly base: string;

  constructor(private state: HostSessionState, private retiredId: string | null = null) {
    this.base = `workspaces/${state.workspaceId}/live-sessions/${state.sessionId}`;
    this.topics = new SessionTopics((topic, listener) => hostServices().realtime.watch(topic, listener), state.sessionId, (event) => {
      if (event === SIGNAL_EVENTS.inputs || event === SIGNAL_EVENTS.catchUp) this.wake();
    });
    this.driver = registrationFor(adapterOfState(state).id).createDriver({
      base: this.base,
      state: () => this.state,
      persist: (patch) => this.persist(patch),
      postLines: async (lines) => {
        if ((this.finished && !this.retiring) || !this.ownsSession()) throw new ServerError("session_ended");
        await hostServices().fetchServer(`${this.base}/lines`, {
          method: "POST",
          body: JSON.stringify({ hostId: this.state.hostId, nativeSessionId: this.state.nativeSessionId, lines }),
        });
        this.reportedFailures.delete("forwarding_failed");
        this.streaks.succeeded("forwarding");
        this.streaks.succeeded("posting codex lines");
      },
      postHostEvents: (events) => this.postHostEvents(events),
      setInputState: this.setInputState,
      isFatal: (error) => hostFailureAction(error) !== "retry",
      onFatal: (error) => {
        if (this.finished || this.retiredId || !this.ownsSession()) return;
        if (hostFailureAction(error) === "pause") this.suspend();
        else this.abandon();
      },
      reportError: (what, error) => this.reportInputError(what, error),
      reportFailure: (code, error) => {
        if (code === "host_reconnect_failed" || code === "host_recovery_exhausted") { this.terminalFailure = code; this.terminalError = error; }
        else this.diagnostic(code, false, error);
      },
      requestUpload: () => {
        this.uploadWanted = true;
      },
      wake: () => this.wake(),
      reportModes: (modes) => this.reportModes(modes),
      reportAgent: (agent) => this.reportAgent(agent),
    });
  }

  /** Teammate messages, Stops and permission decisions that wait for this host, in one call. */
  private async fetchInputs(): Promise<HostInput[]> {
    const query = `hostId=${encodeURIComponent(this.state.hostId)}&kinds=all`;
    return (await hostServices().fetchServerJSON<{ inputs: HostInput[] }>(`${this.base}/inputs/pending?${query}`, { signal: AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS) })).inputs;
  }

  /** Returns false when the input was no longer in one of the `from` states. */
  private readonly setInputState = async (id: string, from: Array<"queued" | "delivering">, to: string, reason?: string): Promise<boolean> =>
    (await hostServices().fetchServerJSON<{ changed: boolean }>(`${this.base}/inputs/${id}/state`, {
      method: "POST",
      body: JSON.stringify({ hostId: this.state.hostId, from, to, reason }),
    })).changed;

  private async postHostEvents(events: HostEvent[]): Promise<void> {
    if ((this.finished && !this.retiring) || !this.ownsSession()) return;
    await hostServices().fetchServer(`${this.base}/host-events`, {
      method: "POST",
      body: JSON.stringify({ hostId: this.state.hostId, events }),
    });
  }

  start(): void {
    if (!this.retiredId) running.set(this.state.sessionId, this);
    if (!this.state.ended) {
      this.stopHeartbeat = startHeartbeat(async () => { await this.sendHeartbeat(); });
      this.driver.start();
    }
    this.scheduleStep();
  }

  /** The next pass comes after the time the driver asks for, so an active session is picked up faster. */
  private scheduleStep(): void {
    if (this.finished) return;
    const delay = this.wakePending ? 0 : (this.driver.pollMs?.() ?? PANE_WATCH_MS);
    this.wakePending = false;
    this.watcher = setTimeout(() => {
      void this.step().finally(() => this.scheduleStep());
    }, delay);
  }

  /** The server signalled new inputs: run the next pass now, or right after the one that is running. */
  private wake(): void {
    if (this.finished) return;
    this.inputWake.signal();
    if (this.stepping) {
      this.wakePending = true;
      return;
    }
    if (this.watcher) clearTimeout(this.watcher);
    this.wakePending = true;
    this.scheduleStep();
  }

  private stopWatching(): void {
    this.topics.close();
  }

  private modes: { permissionMode?: string | null; approvalMode?: string | null } = {};

  private reportModes(modes: { permissionMode?: string | null; approvalMode?: string | null }): void {
    const changed = (Object.keys(modes) as Array<keyof typeof modes>).some((key) => modes[key] != null && modes[key] !== this.modes[key]);
    this.modes = { ...this.modes, ...Object.fromEntries(Object.entries(modes).filter(([, value]) => value != null)) };
    if (changed) void this.sendHeartbeat();
  }

  private agent: { model?: string | null; reasoningEffort?: string | null } = {};

  private reportAgent(agent: { model: string | null; reasoningEffort: string | null }): void {
    const changed = agent.model !== this.agent.model || agent.reasoningEffort !== this.agent.reasoningEffort;
    this.agent = agent;
    this.persist({ model: agent.model, reasoningEffort: agent.reasoningEffort });
    if (changed) void this.sendHeartbeat();
  }

  private async sendHeartbeat(ready = false): Promise<boolean> {
    if (!this.ownsSession() || this.finished) return false;
    try {
      await hostServices().fetchServer(`${this.base}/heartbeat`, {
        method: "POST",
        signal: AbortSignal.timeout(HOST_REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ hostId: this.state.hostId, harnessVersion: this.state.harnessVersion ?? null, ...(ready && this.state.resumeRequestId ? { readyRequestId: this.state.resumeRequestId } : {}), ...this.modes, ...this.agent }),
      });
      this.topics.open();
      this.reportedFailures.delete("heartbeat_failed");
      this.streaks.succeeded("heartbeat");
      void flushSessionFailures();
      return true;
    } catch (error) {
      this.reportInputError("heartbeat", error);
      return false;
    }
  }

  /** The computer woke from sleep: report in and look for inputs now, instead of waiting for the next timer. */
  revive(): void {
    if (this.finished || !this.ownsSession()) return;
    void this.sendHeartbeat();
    this.wake();
  }

  private ownsSession(): boolean {
    return running.get(this.state.sessionId) === this;
  }

  private persist(patch: Partial<HostSessionState>): void {
    if (this.finished && (this.retiredId || !this.ownsSession())) return;
    if (!this.retiredId && !this.ownsSession()) return;
    this.state = { ...this.state, ...patch };
    if (this.retiredId) saveRetiredState(this.state, this.retiredId);
    else saveState(this.state);
    if (patch.openRequests) this.trackOpenRequests(patch.openRequests);
  }

  /** Remembers when each open request was asked, so a host can tell a fresh one from a stale one. */
  private trackOpenRequests(open: string[]): void {
    for (const id of open) if (!this.openSince.has(id)) this.openSince.set(id, Date.now());
    for (const id of [...this.openSince.keys()]) if (!open.includes(id)) this.openSince.delete(id);
  }

  /** There is no login, or this one cannot reach the session (another environment or account). Stop work and keep the saved state. */
  private suspend(): void {
    if (this.finished) return;
    console.warn("[live-session] paused: no login can reach session", this.state.sessionId);
    this.finished = true;
    this.streaks.dispose();
    this.stopWatching();
    this.stopHeartbeat?.();
    this.driver.dispose();
    if (this.watcher) clearTimeout(this.watcher);
    if (this.ownsSession()) running.delete(this.state.sessionId);
    if (this.retiredId) retiredUploads.delete(this.retiredId);
  }

  private abandon(): void {
    const owned = this.ownsSession();
    this.finished = true;
    this.streaks.dispose();
    this.stopWatching();
    this.stopHeartbeat?.();
    this.driver.dispose();
    if (this.watcher) clearTimeout(this.watcher);
    if (this.ownsSession()) running.delete(this.state.sessionId);
    if (this.retiredId) { deleteRetiredState(this.retiredId); retiredUploads.delete(this.retiredId); }
    else if (owned) deleteState(this.state.sessionId);
  }

  private diagnostic(code: SessionFailureCode, terminal: boolean, error?: unknown): void {
    if (this.reportedFailures.has(code) || (!this.retiredId && !this.ownsSession())) return;
    this.reportedFailures.add(code);
    reportSessionFailure({ sessionId: this.state.sessionId, workspaceId: this.state.workspaceId,
      hostId: this.state.hostId, harness: this.state.harness, requestId: this.state.resumeRequestId,
      code, phase: code, terminal, error });
  }

  async ready(): Promise<boolean> {
    return !this.finished && this.ownsSession() && await this.driver.isAlive() && await this.sendHeartbeat(true);
  }

  private async endOnServer(): Promise<boolean> {
    if (!this.ownsSession()) return true;
    try {
      if (this.endReason === "exited") this.diagnostic(this.terminalFailure, true, this.terminalError);
      await hostServices().fetchServer(`${this.base}/end`, {
        method: "POST",
        body: JSON.stringify({ hostId: this.state.hostId, requestId: this.state.resumeRequestId, reason: this.endReason }),
      });
      return true;
    } catch (error) {
      // An already ended or deleted session is the outcome we wanted.
      if (error instanceof ServerError && (error.code === "session_ended" || error.code === "session_not_found")) return true;
      console.error("[live-session] end failed", this.state.sessionId, error);
      return false;
    }
  }

  private async whileAlive(): Promise<void> {
    if (this.inputWake.due()) {
      this.inputWake.asking();
      try {
        this.pending = await this.fetchInputs();
        this.streaks.succeeded("fetching inputs");
      } catch (error) {
        if (hostFailureAction(error) === "retry") {
          this.inputWake.failed();
          this.inputFailureSince ??= performance.now();
        }
        this.reportInputError("fetching inputs", error);
        return;
      }
      if (this.inputFailureLogged && this.inputFailureSince !== null) {
        console.info("[live-session] input polling recovered", this.state.sessionId, Math.round(performance.now() - this.inputFailureSince));
      }
      this.inputFailureSince = null;
      this.inputFailureLogged = false;
      this.topics.open();
      for (const input of this.pending) if (input.state === "queued") trace("host_checked", { sessionId: this.state.sessionId, inputId: input.id }, { host: "live" });
      this.inputWake.answered(this.pending.length);
      this.inputsCheckedAt = Date.now();
      if (this.pending.length > 0) this.lastInputAt = Date.now();
    }
    if (this.inputFailureSince !== null) {
      if (!this.inputFailureLogged && performance.now() - this.inputFailureSince >= 60_000) {
        this.inputFailureLogged = true;
        console.warn("[live-session] input polling unavailable", this.state.sessionId, Math.round(performance.now() - this.inputFailureSince));
      }
      return;
    }
    await this.driver.serve(this.pending);
  }

  private reportInputError(what: string, error: unknown): void {
    const action = hostFailureAction(error);
    if (action === "pause") this.suspend();
    // Only a session that is gone stops the host. Other stop codes can come from a mismatched login or host.
    else if (action === "stop" && error instanceof ServerError && (error.code === "session_ended" || error.code === "session_not_found")) this.abandon();
    else if (action === "retry") {
      console.error(`[live-session] ${what} failed`, error);
      if (SELF_RETRYING.has(what) && !this.streaks.failed(what)) return;
      this.diagnostic(what === "heartbeat" ? "heartbeat_failed" : what === "raw upload" ? "upload_failed" : "forwarding_failed", false, error);
    }
  }

  /** One pass; runs every few seconds and does the next unfinished piece of work. */
  async step(): Promise<void> {
    if (this.stepping || this.finished || (!this.retiredId && !this.ownsSession())) return;
    this.stepping = true;
    try {
      if (!this.state.ended) {
        const rotateTo = this.driver.rotationTarget?.() ?? null;
        if (rotateTo && (await this.rotate(rotateTo))) return;
        const alive = await this.driver.isAlive();
        if (alive) {
          await this.whileAlive();
          return;
        }
        if (!(await this.driver.flush())) return;
        if (!(await this.endOnServer())) return;
        this.stopHeartbeat?.();
        this.stopWatching();
        this.persist({ ended: true });
        hostServices().releaseMcp?.(this.state.sessionId);
      }
      if (await this.finalize()) this.abandon();
    } finally {
      this.stepping = false;
      // A Stop hook that came in during a step is served now.
      if (this.uploadWanted && !this.finished) {
        this.uploadWanted = false;
        void this.uploadIfChanged();
      }
    }
  }

  /**
   * After `/clear` or `/fork` the pane holds a new conversation. This ends the session and starts a linked one on the
   * same pane. Returns true while the old session still has to finish, and false when there is nothing more to do here.
   */
  private async rotate(nativeSessionId: string): Promise<boolean> {
    if (!(await this.driver.flush())) return true;
    try {
      this.successor ??= await this.createSuccessor(nativeSessionId);
    } catch (error) {
      this.reportInputError("starting the linked session", error);
      return true;
    }
    this.endReason = "cleared";
    if (!(await this.endOnServer())) return true;
    this.stopHeartbeat?.();
    this.stopWatching();
    this.persist({ ended: true });
    await hostServices().transferMcp?.(this.state.sessionId, this.successor.sessionId, this.successor.workspaceId, this.successor.hostId);
    saveState(this.successor);
    new SessionHost(this.successor).start();
    this.driver.clearRotation?.();
    return true;
  }

  private async createSuccessor(nativeSessionId: string): Promise<HostSessionState> {
    const { folderPath, hostId, workspaceId, model = null, reasoningEffort = null, harnessVersion = null } = this.state;
    const adapter = adapterOfState(this.state);
    const harness = adapter.harness;
    const created = await hostServices().fetchServerJSON<{ created?: boolean; session: { id: string; status?: string; native_session_id?: string } }>(`workspaces/${workspaceId}/live-sessions`, {
      method: "POST",
      body: JSON.stringify({
        hostId,
        hostName: hostname(),
        folderName: basename(folderPath),
        gitRemote: await gitRemote(folderPath),
        harness,
        adapterId: adapter.id,
        model,
        reasoningEffort,
        nativeSessionId,
        harnessVersion,
        previousSessionId: this.state.sessionId,
      }),
    });
    return {
      sessionId: created.session.id,
      workspaceId,
      hostId,
      nativeSessionId,
      folderPath,
      harness,
      adapterId: adapter.id,
      tmuxSession: this.state.tmuxSession,
      cursors: {},
      rawUploads: {},
      ended: false,
      hookId: this.state.hookId ?? this.state.sessionId,
      model,
      reasoningEffort,
      harnessVersion,
    };
  }

  hasEnded(): boolean {
    return this.state.ended || this.finished;
  }

  /** Uploads raw files newer than the last upload, for a pane that is still running. */
  async uploadIfChanged(): Promise<void> {
    if (this.uploading || this.stepping || this.finished) return;
    this.uploading = true;
    try {
      await this.driver.refresh();
      await this.finalize();
    } finally {
      this.uploading = false;
    }
  }

  async endByOwner(): Promise<void> {
    this.endReason = "ended_by_owner";
    await this.driver.stop();
  }

  async openInTerminal(): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.driver.openInTerminal) return { ok: false, error: "This agent cannot open in a terminal." };
    return this.driver.openInTerminal();
  }

  folderPath(): string {
    return this.state.folderPath;
  }

  isAlive(): Promise<boolean> {
    return this.driver.isAlive();
  }

  async activity(): Promise<SessionActivity> {
    return {
      turnRunning: (await this.driver.turnRunning?.()) ?? false,
      lastInputAt: this.lastInputAt,
      openApprovalsSince: [...this.openSince.values()],
      pendingInputs: this.pending.length,
      inputsCheckedAt: this.inputsCheckedAt,
      unreportedTurns: this.state.pendingTurns?.length ?? (this.state.pendingTurn ? 1 : 0),
    };
  }

  private finalize(): Promise<boolean> {
    return serializeSession(this.state.sessionId, () => this.driver.finalize(), finalizations);
  }

  async retireForResume(): Promise<void> {
    this.finished = true;
    if (this.watcher) clearTimeout(this.watcher);
    this.stopHeartbeat?.();
    this.stopWatching();
    while (this.stepping || this.uploading) await new Promise(done => setTimeout(done, 25));
    this.driver.halt();
    const finalized = await this.finalize().catch(() => false);
    this.driver.dispose();
    if (this.ownsSession()) running.delete(this.state.sessionId);
    if (!finalized && adapterOfStateOrNull(this.state)?.capabilities.rawUpload) {
      this.retiredId = crypto.randomUUID();
      this.state = { ...this.state, ended: true };
      saveRetiredState(this.state, this.retiredId);
      retiredUploads.add(this.retiredId);
      this.finished = false;
      this.scheduleStep();
    }
  }

  async retire(): Promise<boolean> {
    this.retiring = true;
    this.finished = true;
    if (this.watcher) clearTimeout(this.watcher);
    while (this.stepping || this.uploading) await new Promise((done) => setTimeout(done, 100));
    const flushed = (await this.driver.flush()) && (await this.finalize());
    this.stopHeartbeat?.();
    this.stopWatching();
    this.driver.dispose();
    if (this.ownsSession()) running.delete(this.state.sessionId);
    this.retiring = false;
    return flushed;
  }
}

export interface StartSessionInput { harness?: string; folderPath: string; model?: string | null; effort?: string | null; permissionMode?: string; approvalMode?: string; firstMessage?: string; deferFirstMessage?: boolean; startRequestId?: string }

export function startLiveSession(input: StartSessionInput): Promise<StartLiveSessionResult> {
  return serializeSession(input.startRequestId ?? crypto.randomUUID(), () => startSession(input));
}

async function startSession(input: StartSessionInput): Promise<StartLiveSessionResult> {
  if (input.firstMessage !== undefined) {
    const checked = validateSessionMessage(input.firstMessage);
    if (!checked.ok) return { ok: false, error: checked.error };
  }
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };

  const harness = input.harness ?? DEFAULT_HARNESS_ID;
  if (!isHarnessId(harness)) return { ok: false, error: "Choose an agent from the list." };
  const adapter = requireInteractiveAdapter(harness);
  const { launcher } = registrationFor(adapter.id);

  const folderPath = resolve(input.folderPath);
  if (!existsSync(folderPath) || !statSync(folderPath).isDirectory()) return { ok: false, error: "Choose a valid folder." };

  const remote = gitRemote(folderPath);
  const checked = await launcher.check();
  if (!checked.ok) return { ok: false, error: checked.error };
  if (!isKnownModel(harness, input.model)) return { ok: false, error: "Choose a model from the list." };
  if (!isEffortFor(harness, input.model, input.effort)) return { ok: false, error: "Choose a reasoning effort from the list." };

  const modes = harnessModes(harness, input.model);
  if (input.permissionMode !== undefined && !modes.permission.some((mode) => mode.value === input.permissionMode)) return { ok: false, error: "Choose a mode from the list." };
  if (input.approvalMode !== undefined && !modes.approval.some((mode) => mode.value === input.approvalMode)) return { ok: false, error: "Choose an approval mode from the list." };

  const hostId = hostServices().hostId();
  let nativeSessionId = launcher.newNativeSessionId();
  const model = input.model ?? null;
  const effort = input.effort ?? null;
  const harnessVersion = checked.version;

  let sessionId: string;
  try {
    const created = await hostServices().fetchServerJSON<{ created?: boolean; session: { id: string; status?: string; native_session_id?: string } }>(`workspaces/${workspaceId}/live-sessions`, {
      method: "POST",
      body: JSON.stringify({
        hostId,
        ...(input.firstMessage !== undefined ? { firstMessage: input.firstMessage, deferFirstMessage: input.deferFirstMessage, startRequestId: input.startRequestId, folderIdentity: createHash("sha256").update(folderPath).digest("hex") } : {}),
        permissionMode: input.permissionMode,
        approvalMode: input.approvalMode,
        hostName: hostname(),
        folderName: basename(folderPath),
        gitRemote: await remote,
        harness,
        adapterId: adapter.id,
        model,
        reasoningEffort: effort,
        nativeSessionId,
        harnessVersion,
      }),
    });
    sessionId = created.session.id;
    nativeSessionId = created.session.native_session_id ?? nativeSessionId;
    if (created.session.status === "ended") return { ok: false, error: "This session could not start. Start again with a new request.", sessionId };
    if (running.has(sessionId)) return { ok: true, sessionId };
    const saved = loadStates().find((state) => state.sessionId === sessionId && !state.ended);
    if (created.created === false && saved && !saved.launchPending) {
      const restored = await attachSession(saved, "resume");
      return restored.ok ? { ok: true, sessionId } : { ...restored, sessionId };
    }
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "Could not confirm whether the session started. Retry with the same request." };
  }

  let state: HostSessionState = {
    sessionId,
    workspaceId,
    hostId,
    nativeSessionId,
    folderPath,
    harness,
    adapterId: adapter.id,
    cursors: {},
    rawUploads: {},
    ended: false,
    model,
    reasoningEffort: effort,
    harnessVersion,
  };

  if (harness === "claude" && await paneIsAlive(tmuxSessionName(sessionId))) {
    state.tmuxSession = tmuxSessionName(sessionId);
    saveState(state);
    new SessionHost(state).start();
    return { ok: true, sessionId };
  }
  saveState({ ...state, launchPending: true });
  try {
    const assertActive = async () => {
      if (input.firstMessage === undefined) return;
      const view = await hostServices().fetchServerJSON<LiveSessionEventsPage>(`${sessionBase(sessionId)}/events?after=0&limit=1`);
      if (view.session.status === "ended") throw new Error("The session ended while starting.");
    };
    await assertActive();
    const mcp = await hostServices().prepareMcp?.(sessionId, workspaceId, hostId);
    state = { ...state, ...(await launcher.launch({ mcp, sessionId, workspace: { path: folderPath }, model, effort, nativeSessionId, options: { bin: checked.bin, permissionMode: input.permissionMode, approvalMode: input.approvalMode } })) };
  } catch (error) {
    console.error("[live-session] launch failed", error);
    await hostServices().fetchServer(`workspaces/${workspaceId}/live-sessions/${sessionId}/end`, {
      method: "POST",
      body: JSON.stringify({ hostId, reason: "launch_failed" }),
    }).catch(() => {});
    reportSessionFailure({ sessionId, workspaceId, hostId, harness, code: "launch_failed", phase: "launch", terminal: true, error });
    saveState({ ...state, ended: true });
    return { ok: false, error: error instanceof LaunchError ? error.message : launcher.launchFailedMessage, sessionId };
  }

  state.launchPending = false;
  saveState(state);
  const host = new SessionHost(state);
  if (input.firstMessage !== undefined) {
    try {
      const view = await hostServices().fetchServerJSON<LiveSessionEventsPage>(`${sessionBase(sessionId)}/events?after=0&limit=1`);
      if (view.session.status === "ended") {
        await host.endByOwner();
        saveState({ ...state, ended: true });
        return { ok: false, error: "The session ended while starting.", sessionId };
      }
    } catch {
      // The host heartbeat checks ownership again before it can deliver an input.
    }
  }
  host.start();
  return { ok: true, sessionId };
}

/**
 * Runs a session whose server row already exists, such as a cloud session the backend created. `resume` continues the
 * saved conversation, `launch` starts a new one. Throws when the harness cannot start.
 */
export function attachLiveSession(state: HostSessionState, mode: "launch" | "resume"): Promise<{ ok: true; session: AttachedSession } | { ok: false; error: string }> {
  return serializeSession(state.sessionId, () => attachSession(state, mode));
}

async function attachSession(state: HostSessionState, mode: "launch" | "resume"): Promise<{ ok: true; session: AttachedSession } | { ok: false; error: string }> {
  const existing = running.get(state.sessionId);
  if (existing && !existing.hasEnded()) return { ok: false, error: "This session is already running." };
  await existing?.retireForResume();
  const adapter = adapterOfStateOrNull(state);
  if (!adapter) return { ok: false, error: SESSION_FAILURES.unsupported_agent.message };
  const { launcher } = registrationFor(adapter.id);
  const checked = await launcher.check();
  if (!checked.ok) return { ok: false, error: checked.error };
  const model = state.model ?? null;
  const effort = state.reasoningEffort ?? null;
  const options = { bin: checked.bin, ...(mode === "launch" && state.initialPermissionMode ? { permissionMode: state.initialPermissionMode } : {}), ...(mode === "launch" && state.initialApprovalMode ? { approvalMode: state.initialApprovalMode } : {}) };
  const mcp = await hostServices().prepareMcp?.(state.sessionId, state.workspaceId, state.hostId, state.harness === "claude" ? state.hookId : undefined);
  const started =
    mode === "resume"
      ? await launcher.resume({ mcp, sessionId: state.sessionId, nativeSessionId: state.nativeSessionId, model, effort, options })
      : await launcher.launch({ mcp, sessionId: state.sessionId, workspace: { path: state.folderPath }, model, effort, nativeSessionId: state.nativeSessionId, options });
  const next: HostSessionState = { ...state, ...started, harnessVersion: checked.version };
  saveState(next);
  const session = new SessionHost(next);
  session.start();
  return { ok: true, session };
}

export type ResumeSessionResult = { ok: true } | { ok: false; error: string; code?: SessionFailureCode; requestId?: string };

/** Starts an ended session of the owner again on this computer. It is the same session, live again. */
export function resumeLiveSession(sessionId: string): Promise<ResumeSessionResult> {
  return serializeSession(sessionId, () => resumeSession(sessionId));
}

async function resumeSession(sessionId: string): Promise<ResumeSessionResult> {
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) return { ok: false, error: "Sign in to Draft Cloud first." };
  if (running.get(sessionId) && !running.get(sessionId)!.hasEnded()) return { ok: false, error: "This session is already running." };

  let session: LiveSession & { native_session_id?: string | null; host_id?: string; end_reason?: string | null };
  try {
    session = (await hostServices().fetchServerJSON<LiveSessionEventsPage>(`${sessionBase(sessionId)}/events?after=0&limit=1`)).session as typeof session;
  } catch {
    return { ok: false, error: "Could not load the session." };
  }
  const hostId = hostServices().hostId();
  if (session.execution_target !== undefined && session.execution_target !== "host") return { ok: false, error: "Cloud sessions run in Draft Cloud. Nothing on this computer can resume them." };
  if (!session.mine) return { ok: false, error: "Only the person who started a session can resume it." };
  if (session.status !== "ended") return { ok: false, error: "This session is not ended." };
  if (session.end_reason === "cleared") return { ok: false, error: "This conversation was cleared. Open the session that continued it." };
  if (session.host_id !== hostId || !session.native_session_id) return { ok: false, error: "This session ran on another computer. Resume it there." };

  const harness = session.harness ?? DEFAULT_HARNESS_ID;
  if (!isHarnessId(harness)) return { ok: false, error: "This session's agent is not supported by this version of Draft." };
  const requestId = crypto.randomUUID();
  const failure = (code: SessionFailureCode, error?: unknown, message?: string): ResumeSessionResult => {
    const recorded = reportSessionFailure({ sessionId, workspaceId, hostId, harness, requestId,
      expectedRequestId: session.resume_request_id ?? null, code, phase: "resume", terminal: true, error });
    return { ok: false, error: message ?? recorded.message, code, requestId };
  };
  const adapter = session.adapter_id ? getAdapter(session.adapter_id) : interactiveAdapterFor(harness);
  if (!adapter || adapter.harness !== harness) return failure("unsupported_agent");
  const { launcher } = registrationFor(adapter.id);
  const checked = await launcher.check().catch(() => ({ ok: false as const, error: SESSION_FAILURES.resume_check_failed.message }));
  if (!checked.ok) return failure("resume_check_failed", undefined, checked.error);

  await running.get(sessionId)?.retireForResume();
  try {
    await hostServices().fetchServer(`${sessionBase(sessionId)}/reopen`, { method: "POST", body: JSON.stringify({ hostId, requestId }) });
  } catch (error) {
    if (error instanceof ServerError && error.code === "session_already_running") return { ok: false, error: "This session is already running." };
    if (!(error instanceof ServerError && error.code === "session_cleared")) return failure("reopen_failed", error);
    return { ok: false, error: error instanceof ServerError && error.code === "session_cleared" ? "This conversation was cleared." : "Could not reopen the session." };
  }

  let state: HostSessionState = {
    sessionId,
    workspaceId,
    hostId,
    nativeSessionId: session.native_session_id,
    resumeRequestId: requestId,
    folderPath: "",
    harness,
    adapterId: adapter.id,
    cursors: {},
    rawUploads: {},
    ended: false,
    model: session.model ?? null,
    reasoningEffort: session.reasoning_effort ?? null,
    harnessVersion: checked.version,
  };
  try {
    state = { ...state, ...(await launcher.resume({ sessionId, nativeSessionId: session.native_session_id, model: state.model ?? null, effort: state.reasoningEffort ?? null, options: { bin: checked.bin } })) };
  } catch (error) {
    console.error("[live-session] resume failed", error);
    await hostServices().fetchServer(`${sessionBase(sessionId)}/end`, { method: "POST", body: JSON.stringify({ hostId, requestId, reason: "resume_failed" }) }).catch(() => {});
    const code = error instanceof LaunchError && /folder|conversation is not on/.test(error.message) ? "resume_folder_missing" : "resume_failed";
    return failure(code, error);
  }

  saveState(state);
  const host = new SessionHost(state);
  try {
    host.start();
    if (!(await host.ready())) throw new LaunchError("The resumed host could not confirm its connection.");
  } catch (error) {
    await host.endByOwner().catch(() => {});
    await host.retireForResume();
    saveState({ ...state, ended: true });
    return failure("resume_failed", error);
  }
  return { ok: true };
}

/** True when the server says the session does not run on a host. If the server cannot say, it is treated as a computer session, as before. */
async function isCloudSession(sessionId: string): Promise<boolean> {
  try {
    const page = await hostServices().fetchServerJSON<LiveSessionEventsPage>(`${sessionBase(sessionId)}/events?after=0&limit=1`);
    const target = page.session.execution_target;
    return target !== undefined && target !== "host";
  } catch {
    return false;
  }
}

/** Picks up the sessions this machine was forwarding when the app last closed. A cloud session is never picked up here. */
export async function resumeLiveSessions(): Promise<void> {
  void flushSessionFailures();
  for (const state of loadStates()) {
    await serializeSession(state.sessionId, async () => {
      if (running.has(state.sessionId)) return;
      if (await isCloudSession(state.sessionId)) return;
      if (!adapterOfStateOrNull(state)) return refuseUnsupportedState(state);
      const runner = new SessionHost(state);
      runner.start();
      if (!state.ended && (await runner.isAlive())) await runner.uploadIfChanged();
    });
  }
  for (const { id, state } of loadRetiredStates()) {
    if (retiredUploads.has(id)) continue;
    retiredUploads.add(id);
    if (!adapterOfStateOrNull(state)) continue;
    new SessionHost({ ...state, ended: true }, id).start();
  }
}

/**
 * The adapter a saved session runs on: the one it recorded, else the harness's live-session adapter. Throws when neither
 * is known, or when the recorded adapter runs another harness.
 */
function adapterOfState(state: HostSessionState): AdapterDefinition {
  const adapter = state.adapterId ? getAdapter(state.adapterId) : interactiveAdapterFor(state.harness);
  if (!adapter) throw new Error(`No adapter for session: ${state.adapterId ?? state.harness ?? "(none)"}`);
  if (adapter.harness !== state.harness) throw new Error(`Adapter ${adapter.id} does not run harness ${state.harness ?? "(none)"}`);
  return adapter;
}

const adapterOfStateOrNull = (state: HostSessionState): AdapterDefinition | null => {
  try {
    return adapterOfState(state);
  } catch {
    return null;
  }
};

/** A saved state with no known harness, such as a file from before harnesses were recorded. It ends with a recorded failure. */
function refuseUnsupportedState(state: HostSessionState): void {
  reportSessionFailure({ sessionId: state.sessionId, workspaceId: state.workspaceId, hostId: state.hostId,
    harness: state.harness, requestId: state.resumeRequestId, code: "unsupported_agent", phase: "unsupported_agent", terminal: true });
  saveState({ ...state, ended: true });
}
const retiredUploads = new Set<string>();

/** Hides the owner's session in Draft. A session that runs here ends first. Claude's own files stay. */
export function deleteLiveSession(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return serializeSession(sessionId, () => deleteSession(sessionId));
}

async function deleteSession(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const runner = running.get(sessionId);
    if (runner && !runner.hasEnded()) await runner.endByOwner();
    await hostServices().fetchServer(sessionBase(sessionId), { method: "DELETE" });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof ServerError ? error.code : "delete_failed" };
  }
}

export function sessionBase(sessionId: string): string {
  const workspaceId = hostServices().workspaceId();
  if (!workspaceId) throw new ServerError("signed_out");
  return `workspaces/${workspaceId}/live-sessions/${sessionId}`;
}

/** Sends a heartbeat and checks inputs for every session on this computer. Called after the computer wakes. */
export function reviveLiveSessions(): void {
  for (const host of running.values()) host.revive();
}

/** Ids of the live sessions whose pane runs on this computer. */
export function hostedLiveSessionIds(): string[] {
  return [...running.keys()].filter((id) => !running.get(id)!.hasEnded());
}

/** Opens the owner's terminal app on the session's pane. */
export async function openLiveSessionInTerminal(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const runner = running.get(sessionId);
  if (!runner || runner.hasEnded()) return { ok: false, error: "This session does not run on this computer." };
  return runner.openInTerminal();
}

/** The folder a session on this computer works in, or an error when it is unknown. */
export function liveSessionFolder(sessionId: string): { ok: true; folderPath: string } | { ok: false; error: string } {
  const runner = running.get(sessionId);
  if (!runner || runner.hasEnded()) return { ok: false, error: "This session does not run on this computer." };
  const folderPath = runner.folderPath();
  if (!folderPath || !existsSync(folderPath)) return { ok: false, error: "The folder for this session was not found." };
  return { ok: true, folderPath };
}

/** Ends a session that runs on this computer. */
export async function endLiveSession(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const runner = running.get(sessionId);
  if (!runner || runner.hasEnded()) return { ok: false, error: "This session does not run on this computer." };
  try {
    await runner.endByOwner();
    hostServices().releaseMcp?.(sessionId);
    return { ok: true };
  } catch (error) {
    console.error("[live-session] end failed", sessionId, error);
    return { ok: false, error: "Could not end the session." };
  }
}
