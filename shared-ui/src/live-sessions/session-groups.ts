import type { LiveSession } from "./types";

export interface SessionGroup {
  label: "Pinned" | "Today" | "Yesterday" | "Past 7 Days" | "Earlier";
  sessions: LiveSession[];
}

/** When the session last had activity. A session with no events yet counts from its start. */
export const lastActivityAt = (session: Pick<LiveSession, "last_event_at" | "started_at">) => session.last_event_at ?? session.started_at;

const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const newestStartedFirst = (a: LiveSession, b: LiveSession) => Date.parse(b.started_at) - Date.parse(a.started_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * Pinned first, earliest pin first. The rest are newest started first, so a row stays in place when it gets new
 * activity, grouped by the local calendar day of the start: Today, Yesterday, Past 7 Days (2 to 6 days ago) and
 * Earlier. A pinned session shows only under Pinned. Empty groups are left out.
 */
export function groupSessionsByDay(sessions: LiveSession[], now = new Date()): SessionGroup[] {
  const today = dayStart(now);
  const yesterday = dayStart(new Date(today - 1));
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  const groups: SessionGroup[] = [
    { label: "Pinned", sessions: [] },
    { label: "Today", sessions: [] },
    { label: "Yesterday", sessions: [] },
    { label: "Past 7 Days", sessions: [] },
    { label: "Earlier", sessions: [] },
  ];
  const pinned = sessions.filter((s) => s.pinned_at);
  groups[0]!.sessions = pinned.sort((a, b) => Date.parse(a.pinned_at!) - Date.parse(b.pinned_at!) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const session of sessions.filter((s) => !s.pinned_at).sort(newestStartedFirst)) {
    const day = dayStart(new Date(session.started_at));
    groups[day >= today ? 1 : day >= yesterday ? 2 : day >= weekStart ? 3 : 4]!.sessions.push(session);
  }
  return groups.filter((group) => group.sessions.length > 0);
}
