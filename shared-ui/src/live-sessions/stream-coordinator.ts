import { trace } from "./latency-trace";
import { applyStream, dropShownInputs, type SessionStreamMessage } from "./apply-stream";
import { streamTransport } from "./stream-transport";
import type { QueryClient } from "@tanstack/react-query";
import type { SessionLightState } from "draft-core/live-sessions";
import { mergeTranscriptPage, transcriptEvents } from "./transcript-pages";
import { mergeForwardFields, patchSessionFields } from "./sessions-list";
import type { LiveSession, LiveSessionsApi, SessionTranscriptPage } from "./types";
import { logStreamTiming, type SessionStreamData } from "./useSessionStream";

/** After a light refresh, the full state follows once events go quiet this long. */
export const FULL_AFTER_QUIET_MS = 2_000;
/** While a turn runs, the full state is never older than this. A busy turn cannot push it back. */
export const FULL_DEADLINE_MS = 10_000;
/** A failed full refresh retries after 2 s, then 4 s, then every 8 s. */
const RETRY_MS = [2_000, 4_000, 8_000];

type Kind = "light" | "full";
interface Waiter { after: number; resolve(): void }

/**
 * Owns the refreshes of one session stream, so only one runs at a time and none is lost. A light refresh reads the
 * new events and the fields that change during a turn; a full refresh is the stream query's own fetch. A request
 * while one runs is kept for one follow-up, and full beats light.
 */
export class StreamCoordinator {
  private running: Kind | null = null;
  private runStartedAt = 0;
  private pendingLight = false;
  private pendingFullAt: number | null = null;
  private waiters: Waiter[] = [];
  private dirtySince: number | null = null;
  private lastLightAt = 0;
  private settledSeq: number | null = null;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private localSince = 0;
  private observers = 0;
  private epoch = 0;
  private idleWaiters: Array<() => void> = [];
  private streamBuffer: SessionStreamMessage[] = [];
  private filling = false;
  private pingTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSeq = 0;
  api: LiveSessionsApi | null = null;
  sessionId = "";

  constructor(private readonly client: QueryClient, private readonly key: readonly string[]) {}

  attach(api: LiveSessionsApi, sessionId: string) {
    this.api = api;
    this.sessionId = sessionId;
    this.observers++;
    return () => {
      if (--this.observers > 0) return;
      // The view left: drop work it asked for, and ignore results that come back late.
      this.epoch++;
      this.pendingLight = false;
      this.pendingFullAt = null;
      this.dirtySince = null;
      this.failures = 0;
      this.clearTimer();
      if (this.pingTimer) clearTimeout(this.pingTimer);
      this.pingTimer = undefined;
      this.pendingSeq = 0;
      this.streamBuffer = [];
      for (const waiter of this.waiters.splice(0)) waiter.resolve();
    };
  }

  /** Apply pushed data immediately; recover any missing range before applying later messages. */
  async onMessage(message: SessionStreamMessage): Promise<void> {
    if (this.filling) { this.streamBuffer.push(message); return; }
    if (message.kind === "catch-up") { await this.requestFull(); return; }
    if (message.kind === "ping") {
      if (message.seq === undefined) { await this.requestFull(); return; }
      const current = this.client.getQueryData<SessionStreamData>(this.key);
      if (!current?.page) { await this.requestFull(); return; }
      if (message.seq <= current.page.readThrough) return;
      this.pendingSeq = Math.max(this.pendingSeq, message.seq);
      this.pingTimer ??= setTimeout(() => {
        this.pingTimer = undefined;
        const target = this.pendingSeq;
        this.pendingSeq = 0;
        const cursor = this.client.getQueryData<SessionStreamData>(this.key)?.page?.readThrough;
        if (cursor !== undefined && target > cursor) void this.fillRange(cursor, target);
      }, 150);
      return;
    }
    let gap: [number, number] | undefined;
    let refresh = false;
    this.client.setQueryData<SessionStreamData>(this.key, (current) => {
      if (!current) { refresh = true; return current; }
      const result = applyStream(current, message);
      gap = result.gap;
      refresh = !!result.refresh;
      return result.data;
    });
    if (message.kind === "events" && this.pingTimer && !gap) {
      const cursor = this.client.getQueryData<SessionStreamData>(this.key)?.page?.readThrough ?? 0;
      if (cursor >= this.pendingSeq) { clearTimeout(this.pingTimer); this.pingTimer = undefined; this.pendingSeq = 0; }
    }
    if (gap) await this.fillRange(...gap);
    if (refresh) await this.requestFull();
  }

  private async fillRange(after: number, through: number): Promise<void> {
    if (!this.api?.fetchView || this.filling) { void this.requestFull(); return; }
    this.filling = true;
    const epoch = this.epoch;
    try {
      let cursor = after;
      const transport = streamTransport(this.api);
      while (cursor < through) {
        const page = await transport.fetchRange(this.sessionId, cursor, through);
        if (epoch !== this.epoch) return;
        if (page.readThrough <= cursor) throw new Error("session_range_did_not_advance");
        this.client.setQueryData<SessionStreamData>(this.key, (current) => {
          if (!current?.page) return current;
          if (current.page.readThrough >= page.readThrough) return current;
          const merged = mergeTranscriptPage(current.page, page);
          return dropShownInputs({ ...current, page: merged, events: transcriptEvents(merged) });
        });
        cursor = page.readThrough;
      }
    } catch {
      if (epoch === this.epoch) void this.requestFull();
    } finally {
      this.filling = false;
      if (epoch === this.epoch) {
        const buffered = this.streamBuffer.splice(0);
        for (const next of buffered) await this.onMessage(next);
      }
    }
  }

  /** A send changed status or waking on this device. Reads that started before it must not undo that. */
  markLocal() {
    this.localSince = Date.now();
    if (this.running) this.pendingFullAt ??= this.localSince;
  }

  /** Whether a read that started at `startedAt` may overwrite status and waking. */
  ownsStatus(startedAt: number) {
    return startedAt >= this.localSince;
  }

  requestLight() {
    if (!this.canLight()) return this.requestFull();
    if (this.running) { this.pendingLight = true; return Promise.resolve(); }
    void this.runLight();
    return Promise.resolve();
  }

  /** Resolves once a full read that started after this call has finished, whether it worked or not. */
  requestFull(): Promise<void> {
    const at = Date.now();
    const done = new Promise<void>((resolve) => this.waiters.push({ after: at, resolve }));
    if (this.running) this.pendingFullAt ??= at;
    else void this.startFull();
    return done;
  }

  /**
   * Wraps the stream query's fetch, so a mount, poll, focus or invalidation counts as this stream's full read. A
   * light read in progress finishes first.
   */
  async trackFull<T>(read: (startedAt: number) => Promise<T>): Promise<T> {
    while (this.running) await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    const epoch = this.epoch;
    this.running = "full";
    const startedAt = this.runStartedAt = Date.now();
    this.pendingFullAt = this.pendingFullAt !== null && this.pendingFullAt <= startedAt ? null : this.pendingFullAt;
    try {
      const result = await read(startedAt);
      trace("cache_applied", { sessionId: this.sessionId }, { mode: "full" });
      if (epoch === this.epoch) this.fullSucceeded(startedAt);
      return result;
    } catch (error) {
      if (epoch === this.epoch) this.fullFailed();
      throw error;
    } finally {
      this.finish(startedAt);
    }
  }

  private canLight() {
    const data = this.client.getQueryData<SessionStreamData>(this.key);
    return !!this.api?.fetchView && !!data?.page && !data.catchUpPending;
  }

  /** Someone has this session open, so its own topic keeps it current. */
  get observed() {
    return this.observers > 0;
  }

  private startFull() {
    if (!this.client.getQueryCache().find({ queryKey: this.key, exact: true })) {
      // Nothing to refresh: the stream was never loaded or was removed.
      this.pendingFullAt = null;
      for (const waiter of this.waiters.splice(0)) waiter.resolve();
      return Promise.resolve();
    }
    return this.client.refetchQueries({ queryKey: this.key, exact: true }, { cancelRefetch: false }).catch(() => {});
  }

  private async runLight() {
    const data = this.client.getQueryData<SessionStreamData>(this.key);
    if (!this.api?.fetchView || !data?.page) return;
    const epoch = this.epoch;
    const generation = data.generation ?? 0;
    this.running = "light";
    const startedAt = this.runStartedAt = Date.now();
    try {
      const response = await this.api.fetchView(this.sessionId, { after: data.page.readThrough, light: true });
      if (epoch !== this.epoch) return;
      const current = this.client.getQueryData<SessionStreamData>(this.key);
      // An older server, more new events than one page, or a range a catch-up replaced: the full read handles it.
      if (!response.light || response.page.hasNewer || !current?.page || (current.generation ?? 0) !== generation) {
        this.pendingFullAt ??= startedAt;
        return;
      }
      this.commitLight(current, response.page, response.light, startedAt);
      logStreamTiming(this.sessionId, { mode: "light", firstMs: Date.now() - startedAt, totalMs: Date.now() - startedAt, replaced: false, cached: true });
    } catch {
      if (epoch === this.epoch) this.pendingFullAt ??= startedAt;
    } finally {
      this.finish(startedAt);
    }
  }

  private commitLight(current: SessionStreamData, incoming: SessionTranscriptPage, light: SessionLightState, startedAt: number) {
    const page = mergeTranscriptPage(current.page, incoming);
    const fields = light.session;
    const ownsStatus = this.ownsStatus(startedAt);
    if (!ownsStatus) this.pendingFullAt ??= startedAt;
    const session: LiveSession = {
      ...current.session,
      ...mergeForwardFields(current.session, fields),
      open_approval_count: fields.open_approval_count,
      last_failure: fields.last_failure,
      raw_uploaded_at: fields.raw_uploaded_at,
      harness_version: fields.harness_version,
      ...(ownsStatus ? { status: fields.status, waking: fields.waking } : {}),
    } as LiveSession;
    const events = page.events === current.page?.events && page.dependencies === current.page.dependencies ? current.events : transcriptEvents(page);
    this.client.setQueryData<SessionStreamData>(this.key, { ...current, page, events, session, approvals: light.approvals });
    trace("cache_applied", { sessionId: this.sessionId, seq: page?.readThrough }, { mode: "light" });
    patchSessionFields(this.client, session.id, {
      ...mergeForwardFields({}, fields),
      open_approval_count: fields.open_approval_count,
      ...(ownsStatus ? { status: fields.status, waking: fields.waking } : {}),
    }, startedAt);

    const now = Date.now();
    this.lastLightAt = now;
    this.dirtySince ??= startedAt;
    const settled = fields.last_turn_settled_seq ?? 0;
    const turnEnded = this.settledSeq !== null && settled > this.settledSeq;
    this.settledSeq = Math.max(this.settledSeq ?? 0, settled);
    if (turnEnded) this.pendingFullAt ??= now;
    else this.schedule();
  }

  private fullSucceeded(startedAt: number) {
    this.failures = 0;
    const data = this.client.getQueryData<SessionStreamData>(this.key);
    if (data?.session.last_turn_settled_seq !== undefined) this.settledSeq = Math.max(this.settledSeq ?? 0, data.session.last_turn_settled_seq);
    if (this.dirtySince !== null && startedAt >= this.dirtySince) {
      this.dirtySince = null;
      this.clearTimer();
    }
  }

  private fullFailed() {
    if (this.dirtySince === null) return;
    const wait = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)]!;
    this.failures++;
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = undefined; void this.requestFull(); }, wait);
  }

  /** While the state is dirty, ask for a full read when events go quiet, or at the deadline at the latest. */
  private schedule() {
    if (this.dirtySince === null || this.observers === 0) return;
    const due = Math.min(this.lastLightAt + FULL_AFTER_QUIET_MS, this.dirtySince + FULL_DEADLINE_MS);
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = undefined; void this.requestFull(); }, Math.max(0, due - Date.now()));
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private finish(startedAt: number) {
    // React Query saves a full read's result only after its fetch returns. Wait for that, so waiters see the new data
    // and a follow-up refetch is not folded into the fetch that is ending.
    if (this.running === "full") setTimeout(() => this.settle(startedAt), 0);
    else this.settle(startedAt);
  }

  private settle(startedAt: number) {
    const kind = this.running;
    this.running = null;
    if (kind === "full") {
      const [done, waiting] = partition(this.waiters, (w) => w.after <= startedAt);
      this.waiters = waiting;
      for (const waiter of done) waiter.resolve();
    }
    for (const resume of this.idleWaiters.splice(0)) resume();
    if (this.running) return;
    if (this.pendingFullAt !== null && this.observers > 0) {
      this.pendingLight = false;
      void this.startFull();
    } else if (this.pendingFullAt !== null) {
      this.pendingFullAt = null;
    } else if (this.pendingLight) {
      this.pendingLight = false;
      void this.requestLight();
    }
  }
}

function partition<T>(items: T[], test: (item: T) => boolean): [T[], T[]] {
  const yes: T[] = [];
  const no: T[] = [];
  for (const item of items) (test(item) ? yes : no).push(item);
  return [yes, no];
}

const registry = new WeakMap<QueryClient, Map<string, StreamCoordinator>>();

/** The one coordinator of a stream key. The hook, prefetch and the sidebar all reach the same one. */
export function streamCoordinator(client: QueryClient, key: readonly string[]): StreamCoordinator {
  let byKey = registry.get(client);
  if (!byKey) registry.set(client, byKey = new Map());
  const id = JSON.stringify(key);
  let coordinator = byKey.get(id);
  if (!coordinator) byKey.set(id, coordinator = new StreamCoordinator(client, key));
  return coordinator;
}
