import { claudeMcpNameAvailable } from "../../session-mcp";
import { liveTextTopic, LIVE_TEXT_EVENT, type LiveTextChunk } from "../../../live-sessions";
import { ApprovalBroker } from "../../approvals";
import { CLAUDE_MISSING_MESSAGE, CLAUDE_SIGNED_OUT_MESSAGE, readClaudeAuth } from "./claude-check";
import { readAgentDefaults } from "../../agent-defaults";
import { switchClaudeAgent } from "./agent-switch";
import { ControlActions, type ControlInput, type ModeChange } from "../../controls";
import { findHarnessBin } from "../../find-bin";
import { existsSync, readFileSync, statSync } from "fs";
import { TranscriptForwarder, findTranscript, type ForwardedLine } from "../../forwarder";
import { LaunchError, type DriverHost, type HarnessDriver, type HarnessLauncher, type HarnessRegistration, type HostInput } from "../harness-driver";
import { DeltaTail } from "../../delta-tail";
import { materializeAttachments } from "../../attachments";
import { claudeInputText } from "./attachment-text";
import { writeSessionSettings } from "../../hook-settings";
import { deltasPath, ensureHooksServer, registerSessionHooks } from "../../hooks-server";
import { InputDelivery, type PendingInput } from "../../input-delivery";
import { LeadInRelay } from "../../lead-in";
import { LiveTextRelay } from "../../live-text-relay";
import { capturePane, killPane, launchClaudeInTmux, paneIsAlive, pasteIntoPane, pressBackTab, pressEnter, pressEscape, restorePaneSize, tmuxSessionName, attachCommand } from "../../launch";
import { hostServices } from "../../services";
import { CYCLE_MODES, modeFromScreen, switchMode, type ClaudeMode } from "./mode";
import { classifyPane, isTurnRunning } from "../../pane-state";
import { preTrustFolder } from "./pre-trust";
import { putSigned, uploadRawFiles } from "../../raw-upload";
import { rotationTarget } from "../../rotation";
import { readClaudeVersion } from "./version-check";

const END_POLLS = 10;
const END_POLL_MS = 1_000;
const IDLE_POLL_MS = 2_000;
const QUEUED_POLL_MS = 250;
const FLUSH_ATTEMPTS = 20;
const FLUSH_RETRY_MS = 250;
const SETTLE_QUIET_MS = 1_000;
const SETTLE_MAX_MS = 8_000;
const SETTLE_POLL_MS = 200;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Claude Code in a tmux pane: lines come from its transcript, approvals from its hooks. */
export class ClaudeDriver implements HarnessDriver {
  private readonly forwarder: TranscriptForwarder;
  private readonly delivery: InputDelivery;
  private readonly broker: ApprovalBroker;
  private readonly leadIn: LeadInRelay;
  private readonly controls: ControlActions;
  private readonly relay: LiveTextRelay;
  private readonly deltas: DeltaTail;
  private unregisterHooks: (() => void) | null = null;
  private rotateTo: string | null = null;
  private caughtUp = false;
  private halted = false;
  private waiting = false;
  private reportingTurn = false;
  /** Claude rewrites its saved default on every /model, so what "Default" means is read once, when the session starts. */
  private readonly defaults = readAgentDefaults("claude");
  /** The alias and effort the pane runs on. Null means not known yet, so the first change always types its command. */
  private currentModel: string | null;
  private currentEffort: string | null;

  constructor(private readonly host: DriverHost) {
    const state = host.state();
    this.currentModel = state.model ?? this.defaults.model;
    this.currentEffort = state.reasoningEffort ?? null;
    this.forwarder = new TranscriptForwarder({
      nativeSessionId: state.nativeSessionId,
      cursors: state.cursors,
      onCursors: (cursors) => host.persist({ cursors }),
      post: (lines: ForwardedLine[]) => host.postLines(lines),
      isFatal: (error) => host.isFatal(error),
      onFatal: (error) => host.onFatal(error),
      onError: (error) => host.reportError("forwarding", error),
    });
    this.delivery = new InputDelivery({
      setState: host.setInputState,
      capture: () => capturePane(this.tmux),
      turnRunning: () => this.turnRunning(),
      paste: (text) => pasteIntoPane(this.tmux, text),
      pressEnter: () => pressEnter(this.tmux),
      sleep,
      render: async (input) => claudeInputText(input, input.attachments?.length ? await materializeAttachments(host.state().sessionId, input.attachments) : []),
    });
    this.leadIn = new LeadInRelay((events) => host.postHostEvents(events));
    this.relay = new LiveTextRelay({
      send: (chunk: LiveTextChunk) => hostServices().realtime.send(liveTextTopic(host.state().sessionId), LIVE_TEXT_EVENT, chunk),
    });
    this.deltas = new DeltaTail({
      path: deltasPath(state.hookId ?? state.sessionId),
      onPayload: (payload) => {
        this.leadIn.message(payload);
        this.relayDelta(payload);
      },
    });
    this.broker = new ApprovalBroker({
      postEvents: (events) => host.postHostEvents(events),
      paneBlocked: async () => {
        const pane = classifyPane(await capturePane(this.tmux));
        return pane !== "ready" && pane !== "composer_busy";
      },
      oneAtATime: true,
      newId: () => `r${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      onOpen: (id) => host.persist({ openRequests: [...(host.state().openRequests ?? []), id] }),
      onHold: () => this.leadIn.requestOpened(),
      onRelease: () => this.leadIn.requestClosed(),
      onClose: (id) => host.persist({ openRequests: (host.state().openRequests ?? []).filter((open) => open !== id) }),
    });
    this.controls = new ControlActions({
      setState: host.setInputState,
      decide: (requestId, decision, by, extras) => this.broker.decide(requestId, decision, by, extras),
      capture: () => capturePane(this.tmux),
      sendEscape: () => pressEscape(this.tmux),
      setMode: (change) => this.setMode(change),
      postEvents: (events) => host.postHostEvents(events),
    });
  }

  private get tmux(): string {
    return this.host.state().tmuxSession ?? "";
  }

  start(): void {
    const state = this.host.state();
    ensureHooksServer();
    this.unregisterHooks = registerSessionHooks(state.hookId ?? state.sessionId, {
      permission: (payload, signal) => this.broker.hold(payload, signal),
      stopped: () => {
        this.host.requestUpload();
        this.recordSettledTurn();
        if (this.waiting) this.host.wake();
      },
      sessionStarted: (payload) => {
        this.rotateTo ??= rotationTarget(this.host.state().nativeSessionId, payload);
      },
    });
    this.deltas.start();
    for (const requestId of state.openRequests ?? []) {
      void this.broker.closeOnServer(requestId, { requestId, reason: "hook_gone" });
    }
    this.forwarder.start();
    void this.catchUp();
  }

  /** Sends one streamed chunk to viewers, when it belongs to this conversation's current message. */
  private relayDelta(payload: Record<string, unknown>): void {
    const { session_id: sessionId, message_id: messageId, delta, final } = payload;
    if (sessionId !== undefined && sessionId !== this.host.state().nativeSessionId) return;
    if (typeof messageId !== "string" || messageId === "" || typeof delta !== "string") return;
    this.relay.push(messageId, delta, final === true);
  }

  /** Input delivery waits until the transcript is up to date, so a sent message is not called uncertain too soon. */
  private async catchUp(): Promise<void> {
    while (!this.halted && !(await this.forwarder.tick())) await sleep(2_000);
    this.caughtUp = true;
  }

  halt(): void {
    this.halted = true;
    this.forwarder.halt();
    this.deltas.stop();
    this.relay.stop();
  }

  dispose(): void {
    this.deltas.stop(true);
    this.halt();
    this.unregisterHooks?.();
  }

  isAlive(): Promise<boolean> {
    return paneIsAlive(this.tmux);
  }

  flush(): Promise<boolean> {
    this.forwarder.halt();
    return this.forwarder.tick();
  }

  /** Forwards what is written so far and keeps the forwarder running. True when all of it reached the server. */
  async flushNow(): Promise<boolean> {
    for (let attempt = 0; attempt < FLUSH_ATTEMPTS; attempt++) {
      if (this.halted) return false;
      if (await this.forwarder.tick()) return true;
      await sleep(FLUSH_RETRY_MS);
    }
    return false;
  }

  /**
   * Claude's Stop hook can fire before the last line of the turn is written to the transcript, so the closing message would
   * reach the server after the turn was reported as done. Waits until the transcript has stopped growing for a moment.
   */
  private async waitForTranscriptToSettle(): Promise<void> {
    const path = this.forwarder.files()[0]?.path;
    if (!path) return;
    const size = () => { try { return statSync(path).size; } catch { return -1; } };
    const started = Date.now();
    let last = size();
    let quietSince = Date.now();
    while (Date.now() - started < SETTLE_MAX_MS && Date.now() - quietSince < SETTLE_QUIET_MS) {
      await sleep(SETTLE_POLL_MS);
      const now = size();
      if (now !== last) {
        last = now;
        quietSince = Date.now();
      }
    }
  }

  /** Saves the turn that just ended, so it is reported even if this host restarts before the server hears of it. */
  private recordSettledTurn(): void {
    const state = this.host.state();
    if (state.pendingTurn) return;
    const counter = (state.turnCounter ?? 0) + 1;
    this.host.persist({ turnCounter: counter, pendingTurn: { turnKey: `${state.nativeSessionId ?? state.sessionId}:${counter}`, outcome: "completed" } });
    void this.reportSettledTurn();
  }

  /** Posts the pending turn after every line before it has reached the server. Kept pending until the server acknowledges it. */
  private async reportSettledTurn(): Promise<void> {
    const pending = this.host.state().pendingTurn;
    if (!pending || this.reportingTurn || this.halted) return;
    this.reportingTurn = true;
    try {
      await this.waitForTranscriptToSettle();
      if (!(await this.flushNow())) return;
      await this.host.postHostEvents([{ sourceId: `turn:${pending.turnKey}`, kind: "turn_settled", payload: { turnKey: pending.turnKey, outcome: pending.outcome } }]);
      this.host.persist({ pendingTurn: undefined });
    } catch (error) {
      this.host.reportError("turn report", error);
    } finally {
      this.reportingTurn = false;
    }
  }

  pollMs(): number {
    return this.waiting ? QUEUED_POLL_MS : IDLE_POLL_MS;
  }

  /** Claude shows its interrupt hint while a turn runs. */
  async turnRunning(): Promise<boolean> {
    return (await paneIsAlive(this.tmux)) && isTurnRunning(await capturePane(this.tmux));
  }

  async serve(inputs: HostInput[]): Promise<void> {
    this.waiting = inputs.some((i) => i.kind === "message" && i.state === "queued");
    await restorePaneSize(this.tmux).catch(() => {});
    await this.broker.watchPane();
    await this.guarded("mode watch", () => this.watchMode());
    await this.guarded("control actions", () => this.controls.tick(inputs.filter((i): i is ControlInput => i.kind !== "message")));
    if (!this.caughtUp) return;
    if (this.host.state().pendingTurn) void this.reportSettledTurn();
    await this.guarded("input delivery", () => this.delivery.tick(inputs.filter((i): i is PendingInput => i.kind === "message")));
  }

  /** Reports the mode in the footer, so a switch with Shift+Tab in the terminal reaches the chat too. */
  private async watchMode(): Promise<void> {
    const mode = modeFromScreen(await capturePane(this.tmux));
    if (mode) this.host.reportModes({ permissionMode: mode });
  }

  private async setMode(change: ModeChange): Promise<{ ok: true } | { ok: false; note: string }> {
    if (change.agent) {
      const switched = await this.setAgent(change.agent);
      if (!switched.ok || !change.permissionMode) return switched;
    }
    return this.setPermissionMode(change.permissionMode);
  }

  /** Types /model and /effort when the pane is at its prompt, and tells the session what it now runs on. */
  private async setAgent(agent: NonNullable<ModeChange["agent"]>): Promise<{ ok: true } | { ok: false; note: string }> {
    const pane = classifyPane(await capturePane(this.tmux));
    if (pane !== "ready" && pane !== "composer_busy") return { ok: false, note: "Claude is waiting on a prompt, so the model did not change. Answer it first." };
    const model = agent.model ?? this.defaults.model;
    if (!model) return { ok: false, note: "Claude has no saved default model, so choose a model." };
    const effort = agent.reasoningEffort ?? (agent.model === null ? this.defaults.effort : null) ?? "auto";
    const result = await switchClaudeAgent(
      { model: model !== this.currentModel ? model : null, effort: effort !== this.currentEffort ? effort : null },
      { capture: () => capturePane(this.tmux), paste: (text) => pasteIntoPane(this.tmux, text), pressEnter: () => pressEnter(this.tmux), sleep },
    );
    if (!result.ok) return result;
    this.currentModel = model;
    this.currentEffort = effort;
    this.host.reportAgent({ model: agent.model, reasoningEffort: agent.reasoningEffort });
    return { ok: true };
  }

  private async setPermissionMode(target: string | undefined): Promise<{ ok: true } | { ok: false; note: string }> {
    if (!target || !CYCLE_MODES.has(target)) return { ok: false, note: "That mode cannot be set from Draft." };
    const screen = await capturePane(this.tmux);
    const pane = classifyPane(screen);
    if (pane !== "ready" && pane !== "composer_busy") return { ok: false, note: `Claude is waiting on a prompt, so the mode did not change. Answer it first.` };
    const result = await switchMode(
      target as ClaudeMode,
      { capture: () => capturePane(this.tmux), pressBackTab: () => pressBackTab(this.tmux), sleep },
      screen,
    );
    if (result.mode) this.host.reportModes({ permissionMode: result.mode });
    if (result.ok) return { ok: true };
    return { ok: false, note: result.reason === "unreadable" ? "Could not read Claude's mode, so it did not change." : "Could not reach that mode from Draft. Claude's own mode list does not include it." };
  }

  private async guarded(what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.host.reportError(what, error);
    }
  }

  rotationTarget(): string | null {
    return this.rotateTo;
  }

  clearRotation(): void {
    this.rotateTo = null;
  }

  /** Forwards what is new, then uploads the raw transcript files. */
  async finalize(): Promise<boolean> {
    try {
      const rawUploads = await uploadRawFiles(this.forwarder.files(), this.host.state().rawUploads, {
        requestUrls: async (files) =>
          (await hostServices().fetchServerJSON<{ uploads: Array<{ file: string; signedUrl: string }> }>(`${this.host.base}/raw`, {
            method: "POST",
            body: JSON.stringify({ hostId: this.host.state().hostId, files }),
          })).uploads,
        put: putSigned,
        complete: async () => {
          await hostServices().fetchServer(`${this.host.base}/raw/complete`, {
            method: "POST",
            body: JSON.stringify({ hostId: this.host.state().hostId }),
          });
        },
      });
      if (rawUploads !== this.host.state().rawUploads) this.host.persist({ rawUploads });
      return true;
    } catch (error) {
      this.host.reportError("raw upload", error);
      return false;
    }
  }

  refresh(): Promise<boolean> {
    return this.forwarder.tick();
  }

  /** Exits Claude with `/exit` so its own end-of-session hook runs. A pane that will not take it is killed. */
  async stop(): Promise<void> {
    const tmux = this.tmux;
    let screen = await capturePane(tmux);
    if (isTurnRunning(screen) || classifyPane(screen) !== "ready") {
      await pressEscape(tmux).catch(() => {});
      await sleep(1000);
      screen = await capturePane(tmux).catch(() => "");
    }
    if (classifyPane(screen) === "ready" && !isTurnRunning(screen)) {
      await pasteIntoPane(tmux, "/exit");
      await pressEnter(tmux);
      for (let i = 0; i < END_POLLS && (await paneIsAlive(tmux)); i++) await sleep(END_POLL_MS);
    }
    if (await paneIsAlive(tmux)) await killPane(tmux);
  }

  async openInTerminal(): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!(await paneIsAlive(this.tmux))) return { ok: false, error: "The session has already ended." };
    return hostServices().openInTerminal(this.tmux, `exec ${attachCommand(this.tmux)}`);
  }
}

/** The `cwd` Claude records on the lines of its transcript. */
function folderOfTranscript(path: string): string | null {
  for (const line of readFileSync(path, "utf8").split("\n", 50)) {
    const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line)?.[1];
    if (cwd) return JSON.parse(`"${cwd}"`) as string;
  }
  return null;
}

const launcher: HarnessLauncher = {
  id: "claude",
  launchFailedMessage: "Could not start Claude Code.",
  async check() {
    const bin = findHarnessBin("claude");
    if (!bin) return { ok: false, error: CLAUDE_MISSING_MESSAGE };
    const [auth, version] = await Promise.all([readClaudeAuth(bin), readClaudeVersion(bin)]);
    if (auth === "signed_out") return { ok: false, error: CLAUDE_SIGNED_OUT_MESSAGE };
    return { ok: true, bin, version };
  },
  newNativeSessionId: () => crypto.randomUUID(),
  async resume({ mcp, sessionId, nativeSessionId, model, effort, options: { bin } }) {
    // The transcript says which folder the conversation ran in, and Claude finds it only from there.
    const transcript = findTranscript(nativeSessionId);
    const folderPath = transcript ? folderOfTranscript(transcript) : null;
    if (!folderPath || !existsSync(folderPath)) throw new LaunchError("This conversation is not on this computer, or its folder is gone.");
    const tmuxSession = tmuxSessionName(sessionId);
    if (await paneIsAlive(tmuxSession)) throw new LaunchError("This session is already running.");
    preTrustFolder(folderPath);
    if (mcp && !claudeMcpNameAvailable(mcp.serverName, folderPath)) { hostServices().mcpProblem?.(sessionId); mcp = undefined; }
    const settingsPath = writeSessionSettings(sessionId);
    await launchClaudeInTmux({ mcp, tmuxSession, folderPath, claudeBin: bin, nativeSessionId, model, effort, settingsPath, resume: true });
    return { folderPath, tmuxSession };
  },
  async launch({ mcp, sessionId, workspace: { path: folderPath }, model, effort, options: { bin, permissionMode }, nativeSessionId }) {
    const tmuxSession = tmuxSessionName(sessionId);
    preTrustFolder(folderPath);
    if (mcp && !claudeMcpNameAvailable(mcp.serverName, folderPath)) { hostServices().mcpProblem?.(sessionId); mcp = undefined; }
    const settingsPath = writeSessionSettings(sessionId);
    await launchClaudeInTmux({ mcp, tmuxSession, folderPath, claudeBin: bin, nativeSessionId, model, effort, settingsPath, permissionMode });
    return { tmuxSession };
  },
};

export const claude: HarnessRegistration = { launcher, createDriver: (host) => new ClaudeDriver(host) };
