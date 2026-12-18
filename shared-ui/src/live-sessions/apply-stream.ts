import type { LiveSession, LiveSessionEvent, LiveSessionInput } from './types';
import type { SessionStreamData } from './useSessionStream';
import { mergeTranscriptEvents, mergeTranscriptPage, transcriptEvents } from './transcript-pages';

export type PushedInput = {
  id: string; kind: 'message' | 'stop'; state: string; reason: string | null; revision: number;
  author_user_id: string; author_name: string | null; text: string | null; created_at: string;
  consumed_seq: number | null; removed: boolean; has_attachments?: boolean;
};
export type SessionStreamMessage =
  | { kind: 'events'; from_seq: number; to_seq: number; events?: LiveSessionEvent[]; patch?: boolean }
  | { kind: 'input'; input: PushedInput }
  | { kind: 'session'; session: Partial<LiveSession> & { id: string; revision: number; deleted?: boolean } }
  | { kind: 'ping'; seq?: number }
  | { kind: 'catch-up' };

/** Events that change state the snapshot owns (open approvals, subagent summaries), so a full read follows them. */
const STATE_EVENTS = new Set(['permission_request', 'permission_resolved', 'turn_settled']);

/** Removes consumed messages once the transcript has reached the event that shows them. */
export function dropShownInputs(data: SessionStreamData): SessionStreamData {
  const readThrough = data.page?.readThrough ?? 0;
  const shown = Object.entries(data.consumedInputs ?? {}).filter(([, seq]) => seq <= readThrough).map(([id]) => id);
  if (shown.length === 0) return data;
  const consumedInputs = { ...data.consumedInputs };
  for (const id of shown) delete consumedInputs[id];
  return { ...data, consumedInputs, inputs: data.inputs.filter((input) => !shown.includes(input.id)) };
}

const SESSION_FIELDS = ['status', 'waking', 'attempt_started_at', 'title', 'model', 'reasoning_effort', 'permission_mode', 'approval_mode', 'last_seq', 'last_turn_settled_seq', 'open_approval_count', 'end_reason', 'host_name', 'last_failure', 'raw_uploaded_at', 'harness_version'] as const;

export function applyStream(data: SessionStreamData, message: SessionStreamMessage): { data: SessionStreamData; gap?: [number, number]; refresh?: boolean } {
  if (message.kind === 'events') {
    const page = data.page;
    if (!page) return { data, refresh: true };
    const cursor = page.readThrough;
    if (!message.events || message.from_seq > cursor) return message.to_seq > cursor ? { data, gap: [cursor, message.to_seq] } : { data };
    if (message.to_seq <= cursor) {
      if (!message.patch) return { data };
      const events = mergeTranscriptEvents(page.events, message.events.filter((event) => page.events.some((old) => old.seq === event.seq)));
      if (events === page.events) return { data };
      const patched = { ...page, events };
      return { data: { ...data, page: patched, events: transcriptEvents(patched) } };
    }
    const next = mergeTranscriptPage(page, { ...page, events: message.events.filter((event) => event.seq > cursor), dependencies: [], readThrough: message.to_seq, through: message.to_seq, hasNewer: false });
    const applied = dropShownInputs({ ...data, page: next, events: transcriptEvents(next) });
    return { data: applied, refresh: message.events.some((event) => event.seq > cursor && STATE_EVENTS.has(event.kind)) };
  }
  if (message.kind === 'session') {
    const pushed = message.session;
    if (pushed.id !== data.session.id || (data.session.revision ?? -1) >= pushed.revision) return { data };
    if (pushed.deleted) return { data, refresh: true };
    const session = { ...data.session, revision: pushed.revision };
    for (const field of SESSION_FIELDS) if (field in pushed) Object.assign(session, { [field]: pushed[field] });
    return { data: { ...data, session }, refresh: 'open_approval_count' in pushed && pushed.open_approval_count !== data.session.open_approval_count };
  }
  if (message.kind === 'input') {
    const input = message.input;
    const previous = data.inputs.find((item) => item.id === input.id);
    const revisions = data.inputRevisions ?? {};
    if (Math.max(previous?.revision ?? -1, revisions[input.id] ?? -1) >= input.revision) return { data };
    const inputRevisions = { ...revisions, [input.id]: input.revision };
    if (input.kind === 'stop') return { data: { ...data, inputRevisions, stopStates: { ...data.stopStates, [input.id]: input.state } } };
    // The row's signal comes from the database and beats the pushed events, so the message stays until its event is here.
    if (!input.removed && previous && input.consumed_seq != null && input.consumed_seq > (data.page?.readThrough ?? 0)) {
      return { data: { ...data, inputRevisions, consumedInputs: { ...data.consumedInputs, [input.id]: input.consumed_seq } } };
    }
    if (input.removed || input.consumed_seq != null || input.state === 'cancelled' || input.state === 'consumed') return { data: { ...data, inputRevisions, inputs: data.inputs.filter((item) => item.id !== input.id) } };
    if (input.text === null || input.has_attachments || !['queued', 'delivering', 'failed', 'uncertain'].includes(input.state)) return { data, refresh: true };
    const next: LiveSessionInput = { ...previous, id: input.id, author_user_id: input.author_user_id, author_name: input.author_name ?? '', text: input.text, state: input.state as LiveSessionInput['state'], reason: input.reason, revision: input.revision, created_at: input.created_at, updated_at: previous?.updated_at ?? input.created_at, mine: input.author_user_id === data.viewer.id };
    return { data: { ...data, inputRevisions, inputs: previous ? data.inputs.map((item) => item.id === input.id ? next : item) : [...data.inputs, next] } };
  }
  return { data, refresh: true };
}
