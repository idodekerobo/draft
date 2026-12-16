import { sessionSignalTopic } from "draft-core/live-sessions";
import type { LiveSessionsApi, SessionTranscriptPage } from "./types";
import type { PushedInput, SessionStreamMessage } from "./apply-stream";

export interface StreamTransport {
  subscribe(sessionId: string, onMessage: (message: SessionStreamMessage) => void): () => void;
  fetchRange(sessionId: string, after: number, through?: number): Promise<SessionTranscriptPage>;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const cursor = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Unknown versions and incomplete messages fall back to the existing state read. */
export function decodeStreamMessage(event: string, payload: unknown): SessionStreamMessage {
  if (event === "catch-up") return { kind: "catch-up" };
  if (!record(payload) || payload.v !== 1) return { kind: "ping", ...(record(payload) && cursor(payload.seq) ? { seq: payload.seq } : {}) };
  if (event === "events" && cursor(payload.from_seq) && cursor(payload.to_seq) && payload.to_seq >= payload.from_seq &&
      (payload.events === undefined || (Array.isArray(payload.events) && payload.events.every((entry) => record(entry) && cursor(entry.seq) && entry.seq > (payload.from_seq as number) && entry.seq <= (payload.to_seq as number))))) {
    return { kind: "events", from_seq: payload.from_seq, to_seq: payload.to_seq, ...(payload.events === undefined ? {} : { events: payload.events as Extract<SessionStreamMessage, { kind: "events" }>["events"] }), ...(payload.patch === true ? { patch: true } : {}) };
  }
  if (event === "inputs" && record(payload.input)) {
    const input = payload.input;
    if (typeof input.id === "string" && (input.kind === "message" || input.kind === "stop") && cursor(input.revision) && typeof input.state === "string" && typeof input.author_user_id === "string" && typeof input.created_at === "string" && typeof input.removed === "boolean" &&
        (input.text === null || typeof input.text === "string") && (input.author_name === null || typeof input.author_name === "string") &&
        (input.reason === null || typeof input.reason === "string") && (input.consumed_seq === null || cursor(input.consumed_seq))) {
      return { kind: "input", input: input as unknown as PushedInput };
    }
  }
  if (event === "session" && record(payload.session) && typeof payload.session.id === "string" && cursor(payload.session.revision)) {
    return { kind: "session", session: payload.session as Extract<SessionStreamMessage, { kind: "session" }>["session"] };
  }
  return { kind: "ping" };
}

export function streamTransport(api: LiveSessionsApi): StreamTransport {
  return {
    subscribe: (sessionId, onMessage) => api.watchSignals?.(sessionSignalTopic(sessionId), (event, payload) => onMessage(decodeStreamMessage(event, payload))) ?? (() => {}),
    fetchRange: async (sessionId, after, through) => {
      if (!api.fetchView) throw new Error("session_view_unavailable");
      return (await api.fetchView(sessionId, { after, ...(through === undefined ? {} : { through }), state: false })).page;
    },
  };
}
