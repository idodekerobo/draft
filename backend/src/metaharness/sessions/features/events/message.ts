import type { LiveSessionEvent, MessageSource } from "draft-core/live-sessions";

/** A pushed message above this many UTF-8 bytes is sent as a range only; the viewer fetches the events. */
export const PUSH_BUDGET_BYTES = 200_000;

interface Authors {
  bySeq: ReadonlyMap<number, string>;
  sourceBySeq: ReadonlyMap<number, MessageSource>;
}
interface Files {
  bySeq: ReadonlyMap<number, LiveSessionEvent["attachments"]>;
}

/** Adds who wrote each turn, where a Draft message came from, and its files. The page view and the pushed message both use it. */
export function nameEvents(events: LiveSessionEvent[], authors: Authors, files: Files, names: ReadonlyMap<string, string | null>): LiveSessionEvent[] {
  return events.map((event) => {
    const id = authors.bySeq.get(event.seq);
    const source = authors.sourceBySeq.get(event.seq);
    const attachments = files.bySeq.get(event.seq);
    const withFiles = attachments ? { ...event, attachments } : event;
    return id ? { ...withFiles, author_user_id: id, author_name: source ? "Draft" : names.get(id) ?? null, ...(source ? { source } : {}) } : withFiles;
  });
}

/** What the session topic carries for the events with `fromSeq < seq <= toSeq`. */
export function eventsMessage(fromSeq: number, toSeq: number, events: LiveSessionEvent[]) {
  const message = { v: 1, from_seq: fromSeq, to_seq: toSeq, events };
  return new TextEncoder().encode(JSON.stringify(message)).byteLength <= PUSH_BUDGET_BYTES ? message : { v: 1, from_seq: fromSeq, to_seq: toSeq };
}
