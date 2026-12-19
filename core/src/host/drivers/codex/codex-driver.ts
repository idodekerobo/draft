import { codexSessionMcpConfig } from "../../session-mcp";
import { draftSessionPrompt } from "../../session-prompt";
import { materializeAttachments } from "../../attachments";
import { codexAttachmentInput } from "./attachment-input";
import { liveTextTopic, LIVE_TEXT_EVENT, type LiveTextChunk } from "../../../live-sessions";
import { ApprovalBroker } from "../../approvals";
import type { ControlInput } from "../../controls";
import type { ForwardedLine } from "../../forwarder";
import { findHarnessBin } from "../../find-bin";
import { LaunchError, type DriverHost, type SessionMcpConnection, type HarnessDriver, type HarnessLauncher, type HarnessRegistration, type HostInput } from "../harness-driver";
import type { PendingInput } from "../../input-delivery";
import { LiveTextRelay } from "../../live-text-relay";
import { hostServices, runsInSandbox } from "../../services";
import { shellQuote } from "../../launch";
import { codexRequest } from "./approvals";
import { DEFAULT_APPROVAL, DEFAULT_COLLABORATION, approvalOverrides, collaborationUpdate, isApproval, isCollaboration, type CodexApproval, type CodexCollaboration } from "./modes";
import { startAppServer, type AppServer } from "./app-server-process";
import { CODEX_MISSING_MESSAGE, CODEX_SIGNED_OUT_MESSAGE, readCodexAuth, readCodexVersion } from "./codex-check";
import { codexPollMs } from "./poll-interval";
import { backupRollout } from "./rollout-backup";
import { RpcClient, type RpcHandlers } from "./rpc-client";

const THREAD_STREAM = "thread";
const MAX_LINE_CHARS = 1_000_000;
export const TERMINAL_TOKEN_ENV = "DRAFT_CODEX_TOKEN";

interface ThreadStartResult {
  thread: { id: string };
  model?: string;
}

interface ResumedTurn {
  id: string;
  status?: string;
  error?: unknown;
  items?: unknown[];
}

interface ThreadResumeResult {
  thread: { turns?: ResumedTurn[] };
  cwd?: string;
  model?: string;
}

interface TurnStartResult {
  turn: { id: string };
}

type Sink = {
  notification(method: string, params: unknown): void;
  request(id: number | string, method: string, params: unknown): void;
};

/** One app server with its connection and thread. It lives as long as the session runs on this computer. */
class CodexConnection {
  sink: Sink | null = null;
  exitCode: number | null = null;
  busy = false;
  turnId: string | null = null;
  hasTurned = false;
  /** Turns read when the thread was resumed, to post again once a driver is bound. */
  history: ResumedTurn[] = [];
  rpc!: RpcClient;
  /** The model the thread runs, which a collaboration mode change must name. */
  model: string | null = null;
  /** The reasoning effort the thread runs with; null leaves it to Codex. */
  effort: string | null = null;
  /** Turns send the model only after a person changed it; until then the thread keeps its own. */
  modelChosen = false;
  collaboration: CodexCollaboration = DEFAULT_COLLABORATION;
  collaborationChosen = false;
  approval: CodexApproval = DEFAULT_APPROVAL;
  /** Until someone chooses, turns keep the thread's own approval settings. */
  approvalChosen = false;

  constructor(readonly server: AppServer, readonly threadId: string, readonly folderPath: string, readonly bin: string) {
    void server.exited.then(code => { this.exitCode = code; }).catch(() => {});
  }

  isAlive(): boolean {
    return this.rpc.isOpen();
  }

  stop(): void {
    this.rpc.close();
    this.server.stop();
  }
}

const CLOUD_LOGIN_NOTE = "Codex's login stopped working. A workspace admin needs to reconnect it, then send a message again.";

const live = new Map<string, CodexConnection>();

process.on("exit", () => {
  for (const connection of live.values()) connection.server.stop();
});

/** The thread's sandbox. A sandbox machine omits it, so its permission profile in config.toml decides. */
const sandboxParam = (): Record<string, unknown> => (runsInSandbox() ? {} : { sandbox: "workspace-write" });
const sandboxedOptions = () => ({ sandboxed: runsInSandbox() });

async function connect(server: AppServer, handlers: RpcHandlers): Promise<RpcClient> {
  const rpc = await RpcClient.connect(server.url, server.token, handlers);
  await rpc.request("initialize", { clientInfo: { name: "draft", title: "Draft", version: "0" }, capabilities: { experimentalApi: true } });
  rpc.notify("initialized");
  return rpc;
}

/** Starts an app server and connects to it. Notifications reach the connection once the caller sets `route.connection`. */
async function openServer(bin: string, sessionId: string, mcp?: SessionMcpConnection, folderPath?: string) {
  const server = await startAppServer(bin, sessionId, mcp, runsInSandbox() && folderPath ? folderPath : undefined);
  const route: { connection: CodexConnection | null } = { connection: null };
  try {
    const rpc = await connect(server, {
      onNotification: (method, params) => route.connection?.sink?.notification(method, params),
      onRequest: (id, method, params) => route.connection?.sink?.request(id, method, params),
      onClose: () => {},
    });
    return { server, rpc, route };
  } catch (error) {
    server.stop();
    throw error;
  }
}

async function sessionMcpConfig(rpc: RpcClient, mcp: SessionMcpConnection, sessionId: string): Promise<Record<string, unknown>> {
  try {
    const effective = await rpc.request<{ config: { mcp_servers?: Record<string, unknown> } }>("config/read", { includeLayers: false });
    const config = codexSessionMcpConfig(mcp, effective.config);
    if (!config) hostServices().mcpProblem?.(sessionId);
    return config ?? {};
  } catch {
    hostServices().mcpProblem?.(sessionId);
    return {};
  }
}

/**
 * Codex replaces the person's own developer_instructions with this param, so theirs go first.
 * If theirs cannot be read, nothing is sent.
 */
async function developerInstructionsParam(rpc: RpcClient, folderPath: string): Promise<{ developerInstructions?: string }> {
  try {
    const effective = await rpc.request<{ config: { developer_instructions?: string | null } }>("config/read", { includeLayers: false, ...(folderPath ? { cwd: folderPath } : {}) });
    const prompt = draftSessionPrompt();
    const own = effective.config.developer_instructions?.trim();
    return { developerInstructions: own ? `${own}\n\n${prompt}` : prompt };
  } catch {
    return {};
  }
}

/** Starts a new app server and resumes a thread from disk on it. The thread keeps the folder it ran in. */
async function resumeConnection(input: { mcp?: SessionMcpConnection; bin: string; sessionId: string; threadId: string; folderPath: string; model: string | null; effort: string | null }): Promise<CodexConnection> {
  const { server, rpc, route } = await openServer(input.bin, input.sessionId, input.mcp, input.folderPath);
  try {
    const resumed = await rpc.request<ThreadResumeResult>("thread/resume", {
      threadId: input.threadId,
      ...(input.mcp ? { config: await sessionMcpConfig(rpc, input.mcp, input.sessionId) } : {}),
      ...(input.folderPath ? { cwd: input.folderPath } : {}),
      ...(await developerInstructionsParam(rpc, input.folderPath)),
      approvalPolicy: "on-request",
      ...sandboxParam(),
      ...(input.model ? { model: input.model } : {}),
    });
    const connection = new CodexConnection(server, input.threadId, input.folderPath || resumed.cwd || "", input.bin);
    connection.rpc = rpc;
    connection.model = resumed.model ?? input.model;
    connection.effort = input.effort;
    connection.hasTurned = true;
    connection.history = resumed.thread.turns ?? [];
    route.connection = connection;
    return connection;
  } catch (error) {
    rpc.close();
    server.stop();
    throw error;
  }
}

/** Sessions with a turn in progress. A turn stops when Draft quits, because its app server is a child of Draft. */
export function runningCodexTurns(): number {
  return [...live.values()].filter((connection) => connection.busy).length;
}

/** Codex through `codex app-server`: lines are completed items, approvals are server requests. */
export class CodexDriver implements HarnessDriver {
  private readonly broker: ApprovalBroker;
  private readonly requests = new Map<number | string, AbortController>();
  private readonly queue: ForwardedLine[] = [];
  private position = 0;
  private flushing = false;
  private recovered = false;
  private reported = new Map<string, string>();
  private readonly steerFailed = new Set<string>();
  private waiting = false;
  private loginFailureReported = false;
  private halted = false;
  private lastActivityAt = Date.now();
  private ownedConnection: CodexConnection | null = null;
  private attaching = false;
  private attachFailed = false;
  private respawned = false;
  private readonly relay: LiveTextRelay;

  constructor(private readonly host: DriverHost) {
    this.relay = new LiveTextRelay({
      send: (chunk: LiveTextChunk) => hostServices().realtime.send(liveTextTopic(host.state().sessionId), LIVE_TEXT_EVENT, chunk),
    });
    this.broker = new ApprovalBroker({
      postEvents: (events) => host.postHostEvents(events),
      paneBlocked: async () => false,
      newId: () => `r${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      onOpen: (id) => host.persist({ openRequests: [...(host.state().openRequests ?? []), id] }),
      onClose: (id) => host.persist({ openRequests: (host.state().openRequests ?? []).filter((open) => open !== id) }),
    });
  }

  private get connection(): CodexConnection | null {
    return this.ownedConnection;
  }

  start(): void {
    this.ownedConnection = live.get(this.host.state().sessionId) ?? null;
    for (const requestId of this.host.state().openRequests ?? []) {
      void this.broker.closeOnServer(requestId, { requestId, reason: "hook_gone" });
    }
    const connection = this.connection;
    if (connection) {
      this.bind(connection);
      this.backfill(connection.threadId, connection.history);
      connection.history = [];
    } else void this.attach();
  }

  private bind(connection: CodexConnection): void {
    const saved = this.host.state();
    if (isApproval(saved.codexApprovalMode)) {
      connection.approval = saved.codexApprovalMode;
      connection.approvalChosen = true;
    }
    if (isCollaboration(saved.codexPermissionMode)) {
      connection.collaboration = saved.codexPermissionMode;
      connection.collaborationChosen = true;
    }
    this.reportModes(connection);
    connection.sink = {
      notification: (method, params) => this.onNotification(connection, method, params),
      request: (id, method, params) => void this.onRequest(connection, id, method, params),
    };
  }

  /**
   * Starts a new app server for a session whose old one is gone (Draft restarted, or the server crashed),
   * resumes the thread from disk and posts its history again. The server skips items it already has.
   */
  private async attach(): Promise<void> {
    this.attaching = true;
    this.attachFailed = false;
    try {
      const state = this.host.state();
      const bin = findHarnessBin("codex");
      if (!bin) throw new Error("Codex is not installed");
      const mcp = await hostServices().prepareMcp?.(state.sessionId, state.workspaceId, state.hostId);
      const connection = await resumeConnection({ mcp, bin, sessionId: state.sessionId, threadId: state.nativeSessionId, folderPath: state.folderPath, model: state.model ?? null, effort: state.reasoningEffort ?? null });
      if (this.halted) { connection.stop(); return; }
      this.ownedConnection = connection;
      live.set(state.sessionId, connection);
      this.bind(connection);
      this.backfill(connection.threadId, connection.history);
      connection.history = [];
    } catch (error) {
      console.error("[live-session] could not resume the codex thread", error);
      this.attachFailed = true;
      if (!this.halted) this.host.reportFailure?.("host_reconnect_failed", error);
    } finally {
      this.attaching = false;
    }
  }

  private backfill(threadId: string, turns: ResumedTurn[]): void {
    for (const turn of turns) {
      for (const item of turn.items ?? []) this.enqueue({ method: "item/completed", params: { threadId, item } });
      if (turn.status && turn.status !== "inProgress") {
        this.enqueue({ method: "turn/completed", params: { threadId, turn: { id: turn.id, status: turn.status, error: turn.error ?? null } } });
      }
    }
  }

  private onNotification(connection: CodexConnection, method: string, params: unknown): void {
    const p = (params ?? {}) as { threadId?: string; turn?: { id?: string }; requestId?: number | string };
    if (method === "serverRequest/resolved") {
      if (p.requestId !== undefined) this.requests.get(p.requestId)?.abort();
      return;
    }
    if (method === "account/updated") {
      if ((params as { authMode?: unknown } | null)?.authMode === null) this.noteSignedOut();
      return;
    }
    if (p.threadId !== connection.threadId) return;
    if (method === "error" || method === "turn/completed") this.checkUnauthorized(method, params);
    if (method === "item/agentMessage/delta" || method === "item/plan/delta") {
      const { itemId, delta } = params as { itemId?: unknown; delta?: unknown };
      if (typeof itemId === "string" && typeof delta === "string") this.relay.push(itemId, delta, false);
      return;
    }
    if (method === "item/completed") {
      const item = (params as { item?: { id?: unknown; type?: unknown } }).item;
      if ((item?.type === "agentMessage" || item?.type === "plan") && typeof item.id === "string") this.relay.push(item.id, "", true);
    }
    this.lastActivityAt = Date.now();
    if (method === "turn/started") {
      connection.busy = true;
      connection.turnId = p.turn?.id ?? connection.turnId;
      connection.hasTurned = true;
      this.loginFailureReported = false;
    } else if (method === "turn/completed") {
      connection.busy = false;
      connection.turnId = null;
      if (this.waiting) this.host.wake();
      void this.backUp();
    }
    if (method === "item/completed" || method === "turn/completed") this.enqueue({ method, params });
  }

  /** Tells viewers to sign in again. A failed turn is never retried silently. */
  private noteSignedOut(): void {
    this.note(runsInSandbox() ? CLOUD_LOGIN_NOTE : "Codex is signed out. Run codex login in a terminal, then send a message again.");
  }

  /**
   * A login that cannot refresh does not send `account/updated`. The app server reports the turn as failed with
   * `codexErrorInfo: "unauthorized"`, first as an `error` and then in `turn/completed`. It is reported once per turn.
   */
  private checkUnauthorized(method: string, params: unknown): void {
    const info = method === "error"
      ? (params as { error?: { codexErrorInfo?: unknown } } | null)?.error?.codexErrorInfo
      : (params as { turn?: { error?: { codexErrorInfo?: unknown } | null } } | null)?.turn?.error?.codexErrorInfo;
    if (info !== "unauthorized" || this.loginFailureReported) return;
    this.loginFailureReported = true;
    this.noteSignedOut();
    this.host.reportFailure?.("login_failed");
  }

  private note(text: string): void {
    void this.host
      .postHostEvents([{ sourceId: `note:${Date.now()}:${crypto.randomUUID().slice(0, 6)}`, kind: "session_note", payload: { text } }])
      .catch((error) => console.error("[live-session] could not post a note", error));
  }

  private async onRequest(connection: CodexConnection, id: number | string, method: string, params: unknown): Promise<void> {
    const request = codexRequest(method, params);
    if (!request) {
      connection.rpc.respondError(id, -32601, "Draft does not handle this request.");
      return;
    }
    if (request.type === "decline") {
      this.note(request.note);
      connection.rpc.respond(id, request.result);
      return;
    }
    const controller = new AbortController();
    this.requests.set(id, controller);
    const outcome = await this.broker.ask(request.payload, controller.signal);
    this.requests.delete(id);
    // Answered in another client, such as the terminal. Codex already moved on.
    if (controller.signal.aborted || !connection.isAlive()) return;
    // No answer from a person means the request ended without one, so the step is cancelled.
    connection.rpc.respond(id, request.answer(outcome && (outcome.type === "decided" || outcome.type === "expired") ? outcome : { type: "expired" }));
  }

  private enqueue(note: { method: string; params: unknown }): void {
    const raw = JSON.stringify(note);
    this.queue.push(raw.length > MAX_LINE_CHARS ? { stream: THREAD_STREAM, position: this.position++, oversizeBytes: raw.length } : { stream: THREAD_STREAM, position: this.position++, raw });
    void this.drain();
  }

  /** Posts queued lines in order. A line that did not reach the server stays queued for the next pass. */
  private async drain(): Promise<boolean> {
    if (this.flushing) return this.queue.length === 0;
    this.flushing = true;
    try {
      while (this.queue.length > 0 && !this.halted) {
        const batch = this.queue.slice(0, 200);
        try {
          await this.host.postLines(batch);
        } catch (error) {
          if (this.host.isFatal(error)) this.host.onFatal(error);
          else this.host.reportError("posting codex lines", error);
          return false;
        }
        this.queue.splice(0, batch.length);
      }
    } finally {
      this.flushing = false;
    }
    return this.queue.length === 0;
  }

  halt(): void {
    this.halted = true;
    this.relay.stop();
  }

  dispose(): void {
    this.halt();
    for (const controller of this.requests.values()) controller.abort();
    const connection = this.connection;
    if (connection) {
      connection.sink = null;
      connection.stop();
      if (live.get(this.host.state().sessionId) === connection) live.delete(this.host.state().sessionId);
      this.ownedConnection = null;
    }
  }

  /** An app server that dies while the session runs gets one new server. A turn it was running is marked interrupted. */
  async isAlive(): Promise<boolean> {
    if (this.attaching) return true;
    const connection = this.connection;
    if (connection?.isAlive()) return true;
    if (!connection || this.halted) return false;
    const closed = Object.assign(new Error("The Codex connection closed."), { exitCode: connection.exitCode });
    if (this.respawned) { this.host.reportFailure?.("host_recovery_exhausted", closed); return false; }
    this.host.reportFailure?.("host_connection_lost", closed);
    this.respawned = true;
    if (connection.busy && connection.turnId) {
      this.enqueue({ method: "turn/completed", params: { threadId: connection.threadId, turn: { id: connection.turnId, status: "interrupted", error: null } } });
    }
    connection.stop();
    if (live.get(this.host.state().sessionId) === connection) live.delete(this.host.state().sessionId);
    this.ownedConnection = null;
    await this.attach();
    return !this.attachFailed;
  }

  flush(): Promise<boolean> {
    return this.drain();
  }

  refresh(): Promise<boolean> {
    return this.drain();
  }

  async serve(inputs: HostInput[]): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    await this.drain();
    const controls = inputs.filter((i): i is ControlInput => i.kind !== "message");
    const messages = inputs.filter((i): i is PendingInput => i.kind === "message");
    try {
      if (!this.recovered) await this.recover(controls, messages);
      if (!(await this.runControls(connection, controls))) {
        for (const input of messages.filter((message) => message.state === "queued")) {
          await this.host.setInputState(input.id, ["queued"], "failed", "mode_failed");
        }
        return;
      }
      await this.deliver(connection, messages);
    } catch (error) {
      this.host.reportError("codex input", error);
    }
  }

  /** An input left `delivering` by an earlier run has no known outcome. */
  private async recover(controls: ControlInput[], messages: PendingInput[]): Promise<void> {
    for (const input of controls.filter((i) => i.state === "delivering")) await this.host.setInputState(input.id, ["delivering"], "failed", "host_restarted");
    for (const input of messages.filter((i) => i.state === "delivering")) await this.host.setInputState(input.id, ["delivering"], "uncertain", "host_restarted");
    this.recovered = true;
  }

  /** Switches the thread's modes. Returns a note for the viewers when it could not. */
  private async setMode(connection: CodexConnection, payload: { permissionMode?: unknown; approvalMode?: unknown }): Promise<string | null> {
    const { permissionMode, approvalMode } = payload;
    const collaboration = isCollaboration(permissionMode) ? permissionMode : null;
    const approval = isApproval(approvalMode) ? approvalMode : null;
    if (collaboration && !connection.model) return "Codex has not said which model it runs, so the mode did not change.";
    if (!collaboration && !approval) return null;
    try {
      await connection.rpc.request("thread/settings/update", {
        ...(collaboration ? collaborationUpdate(connection.threadId, collaboration, connection.model!, connection.effort) : { threadId: connection.threadId }),
        ...(approval ? approvalOverrides(approval, sandboxedOptions()) : {}),
      });
    } catch (error) {
      return `Codex did not accept the mode settings: ${error instanceof Error ? error.message : "unknown error"}`;
    }
    if (collaboration) {
      connection.collaboration = collaboration;
      connection.collaborationChosen = true;
    }
    if (approval) {
      connection.approval = approval;
      connection.approvalChosen = true;
    }
    this.host.persist({
      ...(isApproval(approvalMode) ? { codexApprovalMode: connection.approval } : {}),
      ...(isCollaboration(permissionMode) ? { codexPermissionMode: connection.collaboration } : {}),
    });
    if (connection.busy && (isApproval(approvalMode) || isCollaboration(permissionMode))) {
      this.note("The new settings apply to the next turn. The running turn and its pending permission requests still use the previous settings.");
    }
    this.reportModes(connection);
    return null;
  }

  /**
   * Switches the model and effort for the turns that follow. Codex keeps what a turn sets for the turns after it.
   * "Default" is looked up in Codex's own model list, so choosing it really goes back. Returns a note when it could not.
   */
  private async setAgent(connection: CodexConnection, payload: { model?: unknown; reasoningEffort?: unknown }): Promise<string | null> {
    if (payload.model === undefined && payload.reasoningEffort === undefined) return null;
    const model = typeof payload.model === "string" ? payload.model : null;
    const effort = typeof payload.reasoningEffort === "string" ? payload.reasoningEffort : null;
    try {
      const listed = await connection.rpc.request<{ data: Array<{ id: string; isDefault?: boolean; defaultReasoningEffort?: string }> }>("model/list", {});
      const entry = model ? listed.data.find((item) => item.id === model) : listed.data.find((item) => item.isDefault);
      if (!entry) return "Codex does not list that model, so the model did not change.";
      connection.model = entry.id;
      connection.modelChosen = true;
      connection.effort = effort ?? entry.defaultReasoningEffort ?? null;
    } catch (error) {
      console.error("[live-session] codex model change failed", error);
      return `Codex did not list its models, so the model did not change: ${error instanceof Error ? error.message : "unknown error"}`;
    }
    this.host.reportAgent({ model, reasoningEffort: effort });
    return null;
  }

  private reportModes(connection: CodexConnection): void {
    this.host.reportModes({ permissionMode: connection.collaboration, approvalMode: connection.approval });
  }

  private async runControls(connection: CodexConnection, controls: ControlInput[]): Promise<boolean> {
    let modesAccepted = true;
    for (const input of controls.filter((i) => i.state === "queued")) {
      if (!(await this.host.setInputState(input.id, ["queued"], "delivering"))) continue;
      try {
        if (input.kind === "permission_decision") {
          const { requestId, decision } = input.payload;
          const decided =
            typeof requestId === "string" &&
            (decision === "allow" || decision === "deny") &&
            this.broker.decide(requestId, decision, { userId: input.author_user_id, name: input.author_name });
          await this.host.setInputState(input.id, ["delivering"], decided ? "consumed" : "failed", decided ? undefined : "request_not_open");
        } else if (input.kind === "set_mode") {
          const note = (await this.setAgent(connection, input.payload)) ?? (await this.setMode(connection, input.payload));
          if (note) { this.note(note); modesAccepted = false; }
          await this.host.setInputState(input.id, ["delivering"], note ? "failed" : "consumed", note ? "pane_unavailable" : undefined);
        } else {
          const interrupted = Boolean(connection.busy && connection.turnId);
          if (interrupted) await connection.rpc.request("turn/interrupt", { threadId: connection.threadId, turnId: connection.turnId });
          await this.host.postHostEvents([{ sourceId: `stop:${input.id}`, kind: "session_note", payload: interrupted
            ? { text: `Stopped by ${input.author_name}`, interrupted_by: { id: input.author_user_id, name: input.author_name } }
            : { text: `${input.author_name} pressed Stop, but nothing was running` } }]);
          await this.host.setInputState(input.id, ["delivering"], "consumed");
        }
      } catch (error) {
        console.error("[live-session] codex control action failed", input.id, error);
        if (input.kind === "set_mode") modesAccepted = false;
        await this.host.setInputState(input.id, ["delivering"], "failed", "pane_unavailable").catch(() => {});
      }
    }
    return modesAccepted;
  }

  private async deliver(connection: CodexConnection, messages: PendingInput[]): Promise<void> {
    const queued = messages.filter((i) => i.state === "queued");
    this.waiting = queued.length > 0 && connection.busy;
    if (queued.length === 0) return;
    this.lastActivityAt = Date.now();
    if (connection.busy) {
      for (const input of queued) {
        if (this.reported.get(input.id) === "composer_busy") continue;
        this.reported.set(input.id, "composer_busy");
        await this.host.setInputState(input.id, ["queued"], "queued", "composer_busy");
      }
      const steered = queued.find((i) => i.payload?.steer && !this.steerFailed.has(i.id));
      if (steered && connection.turnId) await this.steer(connection, steered);
      return;
    }
    const next = queued[0]!;
    if (!(await this.host.setInputState(next.id, ["queued"], "delivering"))) return;
    let input;
    try {
      input = codexAttachmentInput(next, next.attachments?.length ? await materializeAttachments(this.host.state().sessionId, next.attachments) : []);
    } catch (error) {
      console.error("[live-session] attachment download failed", next.id, error);
      await this.host.setInputState(next.id, ["delivering"], "failed", "attachment_failed").catch(() => {});
      return;
    }
    try {
      const started = await connection.rpc.request<TurnStartResult>("turn/start", {
        threadId: connection.threadId,
        input,
        ...(connection.effort ? { effort: connection.effort } : {}),
        ...(connection.modelChosen && connection.model ? { model: connection.model } : {}),
        ...(connection.approvalChosen ? approvalOverrides(connection.approval, sandboxedOptions()) : {}),
        ...(connection.collaborationChosen && connection.model ? { collaborationMode: collaborationUpdate(connection.threadId, connection.collaboration, connection.model, connection.effort).collaborationMode } : {}),
      });
      connection.busy = true;
      connection.turnId = started.turn.id;
      connection.hasTurned = true;
    } catch (error) {
      console.error("[live-session] codex turn/start failed", next.id, error);
      await this.host.setInputState(next.id, ["delivering"], "failed", "not_submitted").catch(() => {});
    }
  }

  /** Adds a message to the turn that runs. If that turn ended meanwhile, the message goes back to waiting for the next one. */
  private async steer(connection: CodexConnection, input: PendingInput): Promise<void> {
    if (!(await this.host.setInputState(input.id, ["queued"], "delivering"))) return;
    let items;
    try {
      items = codexAttachmentInput(input, input.attachments?.length ? await materializeAttachments(this.host.state().sessionId, input.attachments) : []);
    } catch (error) {
      console.error("[live-session] attachment download failed", input.id, error);
      await this.host.setInputState(input.id, ["delivering"], "failed", "attachment_failed").catch(() => {});
      return;
    }
    try {
      await connection.rpc.request("turn/steer", { threadId: connection.threadId, expectedTurnId: connection.turnId, input: items });
    } catch (error) {
      console.error("[live-session] codex turn/steer failed", input.id, error);
      this.steerFailed.add(input.id);
      this.reported.delete(input.id);
      await this.host.setInputState(input.id, ["delivering"], "queued", "composer_busy").catch(() => {});
    }
  }

  async turnRunning(): Promise<boolean> {
    return this.connection?.busy ?? false;
  }

  pollMs(): number {
    return codexPollMs({ busy: this.connection?.busy ?? false, lastActivityAt: this.lastActivityAt, now: Date.now() });
  }

  rotationTarget(): string | null {
    return null;
  }

  clearRotation(): void {}

  async finalize(): Promise<boolean> {
    return (await this.drain()) && (await this.backUp());
  }

  /** A sandbox's volume can be lost, so the thread's rollout is kept on the server. A person's own computer keeps it. */
  private async backUp(): Promise<boolean> {
    const connection = this.connection;
    if (!runsInSandbox() || !connection?.hasTurned) return true;
    return backupRollout(this.host, connection.threadId);
  }

  /** Stops the running turn, then the app server. Codex keeps the thread on disk. */
  async stop(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    if (connection.busy && connection.turnId) {
      await connection.rpc.request("turn/interrupt", { threadId: connection.threadId, turnId: connection.turnId }).catch(() => {});
    }
    connection.stop();
  }

  async openInTerminal(): Promise<{ ok: true } | { ok: false; error: string }> {
    const connection = this.connection;
    if (!connection || !connection.isAlive()) return { ok: false, error: "The session has already ended." };
    // A thread exists on disk only after its first turn, and the terminal can resume only a thread on disk.
    if (!connection.hasTurned) return { ok: false, error: "Send a first message, then open the terminal." };
    const command = [
      `cd ${shellQuote(connection.folderPath)}`,
      `export ${TERMINAL_TOKEN_ENV}=${shellQuote(connection.server.token)}`,
      `exec ${shellQuote(connection.bin)} resume --remote ${shellQuote(connection.server.url)} --remote-auth-token-env ${TERMINAL_TOKEN_ENV} ${shellQuote(connection.threadId)}`,
    ].join("\n");
    return hostServices().openInTerminal(`codex-${connection.threadId}`, command);
  }
}

const launcher: HarnessLauncher = {
  id: "codex",
  launchFailedMessage: "Could not start Codex.",
  async check() {
    const bin = findHarnessBin("codex");
    if (!bin) return { ok: false, error: CODEX_MISSING_MESSAGE };
    if ((await readCodexAuth(bin)) === "signed_out") return { ok: false, error: CODEX_SIGNED_OUT_MESSAGE };
    return { ok: true, bin, version: await readCodexVersion(bin) };
  },
  newNativeSessionId: () => "",
  async resume({ mcp, sessionId, nativeSessionId, model, effort, options: { bin } }) {
    try {
      const connection = await resumeConnection({ mcp, bin, sessionId, threadId: nativeSessionId, folderPath: "", model, effort });
      live.set(sessionId, connection);
      return { folderPath: connection.folderPath };
    } catch (error) {
      throw new LaunchError(`Codex could not resume the session: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  },
  async launch({ mcp, sessionId, workspace: { path: folderPath }, model, effort, options: { bin, permissionMode, approvalMode } }) {
    const { server, rpc, route } = await openServer(bin, sessionId, mcp, folderPath);
    try {
      const started = await rpc.request<ThreadStartResult>("thread/start", {
        ...(mcp ? { config: await sessionMcpConfig(rpc, mcp, sessionId) } : {}),
        ...(model ? { model } : {}),
        ...(await developerInstructionsParam(rpc, folderPath)),
        cwd: folderPath,
        approvalPolicy: "on-request",
        ...sandboxParam(),
      }).catch((error: Error) => {
        throw new LaunchError(`Codex could not start the session: ${error.message}`);
      });
      const connection = new CodexConnection(server, started.thread.id, folderPath, bin);
      connection.rpc = rpc;
      connection.model = started.model ?? model;
      connection.effort = effort;
      const collaboration = isCollaboration(permissionMode) ? permissionMode : null;
      const approval = isApproval(approvalMode) ? approvalMode : null;
      if (collaboration && !connection.model) throw new LaunchError("Codex did not report a model, so the selected mode could not be applied.");
      if (collaboration || approval) {
        await rpc.request("thread/settings/update", {
          ...(collaboration ? collaborationUpdate(started.thread.id, collaboration, connection.model!, effort) : { threadId: started.thread.id }),
          ...(approval ? approvalOverrides(approval, sandboxedOptions()) : {}),
        });
      }
      if (collaboration) { connection.collaboration = collaboration; connection.collaborationChosen = true; }
      if (approval) { connection.approval = approval; connection.approvalChosen = true; }
      route.connection = connection;
      live.set(sessionId, connection);
      return {
        nativeSessionId: started.thread.id,
        ...(collaboration ? { codexPermissionMode: collaboration } : {}),
        ...(approval ? { codexApprovalMode: approval } : {}),
      };
    } catch (error) {
      rpc.close();
      server.stop();
      throw error;
    }
  },
};

export const codex: HarnessRegistration = { launcher, createDriver: (host) => new CodexDriver(host) };
