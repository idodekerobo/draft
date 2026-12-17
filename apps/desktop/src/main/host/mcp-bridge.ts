import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import type { SessionMcpConnection } from "draft-core/host/drivers/harness-driver";
import { hostMcpDir } from "draft-core/host/cursor-store";
import { McpStatusStore } from "./mcp-status";
import { bufferMcpBody, McpTransportError, type SessionMcpBinding } from "./mcp-transport";

export { hostMcpDir };
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_ENV = "DRAFT_SESSION_MCP_TOKEN";
const CACHED_METHODS = new Set(["initialize", "tools/list"]);
const CACHED_METHOD_TIMEOUT_MS = 8_000;
const BUSY_RETRY_MS = 3_000;
const BUSY_RETRY_INTERVAL_MS = 150;
const BUSY_RETRY_COOLDOWN_MS = 30_000;

type Envelope = { method?: string; id?: unknown; params?: { cursor?: unknown } };
type Failure = { kind: "sign_in_required" | "workspace_changed" | "upstream_unavailable" } | { kind: "refused"; status: number };
type RestoreOutcome = "ready" | "busy" | "unavailable";

function failureMessage(failure: Failure): string {
  switch (failure.kind) {
    case "sign_in_required": return "The user is signed out of Draft. Don't retry. Ask them to sign in to the Draft app, then try again.";
    case "workspace_changed": return "The Draft app is on a different workspace than this session. Don't retry. Ask the user to switch back.";
    case "upstream_unavailable": return "Draft is temporarily unreachable. If this was a read, wait a few seconds and retry up to 3 times. If it was a write, it may have gone through: check before you retry.";
    case "refused": return `Draft refused this request (${failure.status}). Don't retry it unchanged.`;
  }
}

function failureOfStatus(status: number): Failure {
  if (status === 401) return { kind: "sign_in_required" };
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return { kind: "refused", status };
  return { kind: "upstream_unavailable" };
}

/** The result of the response to `id`, from a JSON body or an SSE stream. */
function resultOf(body: string, contentType: string, id: unknown): unknown {
  const payloads = contentType.includes("text/event-stream")
    ? body.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n"))
    : [body];
  for (const payload of payloads) {
    try {
      const message = JSON.parse(payload) as { id?: unknown; result?: unknown } | null;
      if (message && message.id === id && message.result !== undefined) return message.result;
    } catch { /* Not a JSON-RPC message. */ }
  }
  return undefined;
}

export class SessionMcpBridge {
  readonly status = new McpStatusStore();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private restoring: Promise<boolean> | null = null;
  private lastBusyAt = -Infinity;
  private bindings = new Map<string, SessionMcpBinding & { token: string }>();
  private lease: string | null = null;
  private ownerNonce = crypto.randomUUID();
  constructor(private readonly options: {
    directory: string;
    apiUrl: string;
    workspaceId(): string | null;
    send(binding: SessionMcpBinding, request: Request): Promise<Response>;
    busyRetryMs?: number;
  }) {}

  private path(name: string): string { return join(this.options.directory, name); }
  private read(name: string): unknown {
    try { return JSON.parse(readFileSync(this.path(name), "utf8")); } catch { return null; }
  }
  private write(name: string, value: unknown): void {
    const temporary = this.path(`${name}.${this.ownerNonce}.tmp`);
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, this.path(name));
  }
  private acquire(): boolean {
    const lease = this.path("owner");
    try { mkdirSync(lease, { mode: 0o700 }); }
    catch {
      const recovery = this.path("owner-recovery");
      try { mkdirSync(recovery, { mode: 0o700 }); } catch { return false; }
      try {
        const owner = JSON.parse(readFileSync(join(lease, "pid.json"), "utf8"));
        if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
        try { process.kill(owner.pid, 0); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
        rmSync(lease, { recursive: true });
        mkdirSync(lease, { mode: 0o700 });
      } catch { return false; }
      finally { rmSync(recovery, { recursive: true }); }
    }
    writeFileSync(join(lease, "pid.json"), JSON.stringify({ pid: process.pid, nonce: this.ownerNonce }), { mode: 0o600 });
    this.lease = lease;
    return true;
  }
  async restore(): Promise<boolean> {
    if (this.server) return true;
    if (this.restoring) return this.restoring;
    this.restoring = this.restoreWithRetry().finally(() => { this.restoring = null; });
    return this.restoring;
  }
  // The port or the lease is often held for a moment by the previous app process as it quits.
  private async restoreWithRetry(): Promise<boolean> {
    const coolingDown = Date.now() - this.lastBusyAt < BUSY_RETRY_COOLDOWN_MS;
    const deadline = Date.now() + (coolingDown ? 0 : this.options.busyRetryMs ?? BUSY_RETRY_MS);
    let outcome = this.restoreOnce();
    while (outcome === "busy" && Date.now() < deadline) {
      await Bun.sleep(BUSY_RETRY_INTERVAL_MS);
      outcome = this.restoreOnce();
    }
    this.lastBusyAt = outcome === "busy" ? Date.now() : -Infinity;
    return outcome === "ready";
  }
  private restoreOnce(): RestoreOutcome {
    mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
    if (!this.lease && !this.acquire()) return "busy";
    const saved = this.read("endpoint.json") as { port?: number; origin?: string } | null;
    const origin = new URL(this.options.apiUrl).origin;
    if (saved && (saved.origin !== origin || !Number.isInteger(saved.port) || saved.port! < 1 || saved.port! > 65535)) return "unavailable";
    try {
      this.server = Bun.serve({ hostname: "127.0.0.1", port: saved?.port ?? 0, fetch: (request) => this.handle(request) });
    } catch { return "busy"; }
    try {
      this.write("endpoint.json", { port: this.server.port, origin });
      return "ready";
    } catch {
      void this.server.stop(true);
      this.server = null;
      return "unavailable";
    }
  }
  async prepare(binding: SessionMcpBinding, endpointId = binding.sessionId): Promise<SessionMcpConnection | undefined> {
    if (!SESSION.test(binding.sessionId) || !SESSION.test(endpointId)) return undefined;
    if (!this.bindings.has(endpointId)) this.status.set(binding.sessionId, { state: "connecting" });
    if (!await this.restore()) {
      this.status.set(binding.sessionId, { state: "unavailable", reason: "bridge_port_unavailable" });
      return undefined;
    }
    const saved = this.read(`${endpointId}.json`) as (SessionMcpBinding & { token?: string }) | null;
    if (saved && (saved.workspaceId !== binding.workspaceId || saved.hostId !== binding.hostId || !/^[a-f0-9]{64}$/.test(saved.token ?? ""))) {
      this.status.set(binding.sessionId, { state: "unavailable", reason: "connection_failed" });
      return undefined;
    }
    const token = saved?.token ?? crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
    this.write(`${endpointId}.json`, { ...binding, token });
    writeFileSync(this.path(`${endpointId}.token`), token, { mode: 0o600 });
    this.bindings.set(endpointId, { ...binding, token });
    return { serverName: `draft_session_${endpointId.replaceAll("-", "_")}`, url: `http://127.0.0.1:${this.server!.port}/mcp/${endpointId}`, tokenEnvVar: TOKEN_ENV, token, tokenFile: this.path(`${endpointId}.token`) };
  }
  release(sessionId: string): void {
    for (const [endpointId, binding] of this.bindings) {
      if (binding.sessionId !== sessionId) continue;
      this.bindings.delete(endpointId);
      for (const suffix of ["json", "token"]) {
        try { unlinkSync(this.path(`${endpointId}.${suffix}`)); } catch { /* Already removed. */ }
      }
    }
    this.status.set(sessionId, null);
  }
  async transfer(fromSessionId: string, binding: SessionMcpBinding): Promise<void> {
    for (const [endpointId, previous] of this.bindings) {
      if (previous.sessionId === fromSessionId && previous.workspaceId === binding.workspaceId && previous.hostId === binding.hostId) {
        await this.prepare(binding, endpointId);
        this.status.set(fromSessionId, null);
      }
    }
  }
  disable(): void { this.bindings.clear(); this.status.clear(); }
  private cacheName(workspaceId: string): string {
    return `cache-${createHash("sha256").update(workspaceId).digest("hex").slice(0, 32)}.json`;
  }
  private remember(workspaceId: string, method: string, result: unknown): void {
    if (result === undefined || (result as { nextCursor?: unknown }).nextCursor !== undefined) return;
    try {
      const cached = this.read(this.cacheName(workspaceId)) as Record<string, unknown> | null;
      this.write(this.cacheName(workspaceId), { ...cached, [method]: result });
    } catch { /* The cache is optional. */ }
  }
  // An agent cannot retry a tool it never saw, so the handshake and tool list survive an outage.
  private failure(envelope: Envelope | null, failure: Failure, workspaceId: string): Response {
    if (envelope && !("id" in envelope)) return new Response(null, { status: 202 });
    const message = failureMessage(failure);
    if (envelope?.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: envelope.id, result: { isError: true, content: [{ type: "text", text: message }] } });
    if (envelope?.method && CACHED_METHODS.has(envelope.method) && !envelope.params?.cursor && failure.kind !== "refused") {
      const cached = (this.read(this.cacheName(workspaceId)) as Record<string, unknown> | null)?.[envelope.method];
      if (cached !== undefined) return Response.json({ jsonrpc: "2.0", id: envelope.id, result: cached });
    }
    return Response.json({ jsonrpc: "2.0", id: envelope?.id ?? null, error: { code: -32001, message } }, { status: 503 });
  }
  private async handle(request: Request): Promise<Response> {
    const match = /^\/mcp\/([a-f0-9-]+)$/.exec(new URL(request.url).pathname);
    const binding = match ? this.bindings.get(match[1]!) : undefined;
    const token = /^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    if (!binding || Buffer.byteLength(token) !== Buffer.byteLength(binding.token) || !timingSafeEqual(Buffer.from(token), Buffer.from(binding.token))) return new Response(null, { status: 403 });
    let envelope: Envelope | null = null;
    try {
      const body = await bufferMcpBody(request);
      if (body) {
        const parsed = JSON.parse(new TextDecoder().decode(body));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Response(null, { status: 400 });
        envelope = parsed;
      }
      if (this.options.workspaceId() !== binding.workspaceId) return this.failure(envelope, { kind: this.options.workspaceId() ? "workspace_changed" : "sign_in_required" }, binding.workspaceId);
      const method = envelope?.method && CACHED_METHODS.has(envelope.method) && !envelope.params?.cursor ? envelope.method : null;
      const signal = method ? AbortSignal.any([request.signal, AbortSignal.timeout(CACHED_METHOD_TIMEOUT_MS)]) : request.signal;
      const forwarded = new Request(request.url, { method: request.method, headers: request.headers, body, signal });
      const response = await this.options.send(binding, forwarded);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const failure = failureOfStatus(response.status);
        this.status.set(binding.sessionId, { state: "unavailable", reason: failure.kind === "sign_in_required" ? "sign_in_required" : "upstream_unavailable" });
        return this.failure(envelope, failure, binding.workspaceId);
      }
      let responseBody: BodyInit | null = response.body;
      if (method) {
        const text = await response.text();
        this.remember(binding.workspaceId, method, resultOf(text, response.headers.get("content-type") ?? "", envelope!.id));
        responseBody = text;
      }
      this.status.set(binding.sessionId, { state: "ready" });
      const headers = new Headers(response.headers);
      headers.delete("www-authenticate"); headers.delete("location"); headers.delete("set-cookie");
      if (method) { headers.delete("content-length"); headers.delete("content-encoding"); }
      return new Response(responseBody, { status: response.status, headers });
    } catch (error) {
      const reason = error instanceof McpTransportError ? error.reason : "upstream_unavailable";
      this.status.set(binding.sessionId, { state: "unavailable", reason });
      return this.failure(envelope, { kind: reason }, binding.workspaceId);
    }
  }
  async close(): Promise<void> {
    if (this.server) await this.server.stop(true);
    this.server = null;
    if (this.lease) {
      try {
        const owner = JSON.parse(readFileSync(join(this.lease, "pid.json"), "utf8"));
        if (owner.nonce === this.ownerNonce) rmSync(this.lease, { recursive: true });
      } catch { /* Another process owns the lease. */ }
    }
    this.lease = null;
    this.bindings.clear();
  }
}
