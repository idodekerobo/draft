export type TraceStep =
  | "input_committed" | "host_checked" | "input_claimed" | "event_committed"
  | "topic_received" | "cache_applied" | "rendered";

export interface TraceIds {
  sessionId: string;
  seq?: number;
  inputId?: string;
}

/** Staging measurement only. The backend and host read `DRAFT_LATENCY_TRACE=1`; an app reads `localStorage.latencyTrace = "1"`. */
export function latencyTraceEnabled(): boolean {
  if (typeof process !== "undefined" && process.env?.DRAFT_LATENCY_TRACE === "1") return true;
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("latencyTrace") === "1";
  } catch {
    return false;
  }
}

/** Logs one pipeline step with ids and a timestamp. Never pass message text or file content. */
export function trace(step: TraceStep, ids: TraceIds, extra?: Record<string, string | number | boolean | null>): void {
  if (!latencyTraceEnabled()) return;
  console.info(`[latency] ${step}`, { ...ids, at: Date.now(), ...extra });
}

/** Traces a message that arrived on a session topic. Other topics are ignored. */
export function traceTopicMessage(topic: string, event: string, payload: unknown): void {
  const prefix = "signals:session:";
  if (!topic.startsWith(prefix) || !latencyTraceEnabled()) return;
  const seq = (payload as { seq?: unknown } | null | undefined)?.seq;
  trace("topic_received", { sessionId: topic.slice(prefix.length), ...(typeof seq === "number" ? { seq } : {}) }, { event });
}
