import type { LiveSession } from "./types";

export interface SessionGroup {
  label: "Today" | "Yesterday" | "Earlier";
  sessions: LiveSession[];
}

/** When the session last had activity. A session with no events yet counts from its start. */
export const lastActivityAt = (session: Pick<LiveSession, "last_event_at" | "started_at">) => session.last_event_at ?? session.started_at;

const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** Newest started first, so a row stays in place when it gets new activity. Grouped by the local calendar day of the start. Empty groups are left out. */
export function groupSessionsByDay(sessions: LiveSession[], now = new Date()): SessionGroup[] {
  const today = dayStart(now);
  const yesterday = dayStart(new Date(today - 1));
  const groups: SessionGroup[] = [
    { label: "Today", sessions: [] },
    { label: "Yesterday", sessions: [] },
    { label: "Earlier", sessions: [] },
  ];
  const sorted = [...sessions].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  for (const session of sorted) {
    const day = dayStart(new Date(session.started_at));
    groups[day >= today ? 0 : day >= yesterday ? 1 : 2]!.sessions.push(session);
  }
  return groups.filter((group) => group.sessions.length > 0);
}
