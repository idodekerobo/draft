import type { CalendarEvent, CalendarEventTime } from "./api";

const MAX_DESCRIPTION_CHARS = 4000;

export const isAllDay = (time: CalendarEventTime | undefined): boolean => time?.date !== undefined && time.dateTime === undefined;

/** The moment an event starts, for ordering. An all-day event starts at midnight UTC of its date. */
export function startMs(event: CalendarEvent): number | null {
  const value = event.start?.dateTime ?? (event.start?.date ? `${event.start.date}T00:00:00Z` : undefined);
  const ms = value ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

const timeText = (time: CalendarEventTime | undefined): string | null => time?.dateTime ?? time?.date ?? null;

export function meetLink(event: CalendarEvent): string | null {
  return event.hangoutLink ?? event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === "video")?.uri ?? null;
}

function guests(event: CalendarEvent) {
  return (event.attendees ?? []).filter((attendee) => !attendee.resource);
}

/** The signed-in person's own answer. Null when the event has no guests. */
export function myResponse(event: CalendarEvent): string | null {
  return event.attendees?.find((attendee) => attendee.self)?.responseStatus ?? null;
}

/** One line a search result shows under the title. */
function snippet(event: CalendarEvent): string {
  const others = guests(event).filter((attendee) => !attendee.self).length;
  return [
    event.location,
    others > 0 ? `${others} ${others === 1 ? "guest" : "guests"}` : null,
    myResponse(event) ? `you: ${myResponse(event)}` : null,
    event.recurringEventId || event.recurrence ? "repeats" : null,
  ].filter(Boolean).join(" · ");
}

/** What a search lists for an event. Missing transparency means busy. */
export function renderEventSummary(event: CalendarEvent, calendar: { id: string; name?: string }) {
  return {
    id: event.id,
    calendarId: calendar.id,
    calendarName: calendar.name ?? null,
    title: event.summary ?? "(no title)",
    date: timeText(event.start),
    start: timeText(event.start),
    end: timeText(event.end),
    allDay: isAllDay(event.start),
    status: event.status ?? "confirmed",
    busy: event.transparency !== "transparent",
    myResponse: myResponse(event),
    isRecurring: Boolean(event.recurringEventId || event.recurrence),
    hasMeet: meetLink(event) !== null,
    snippet: snippet(event),
  };
}

/** Everything `connections.read` shows for one event. For an all-day event, `end` is the day after the last day. */
export function renderEvent(event: CalendarEvent, calendar: { id: string; name?: string }) {
  const description = event.description ?? null;
  const cut = description !== null && description.length > MAX_DESCRIPTION_CHARS;
  return {
    id: event.id,
    calendarId: calendar.id,
    calendarName: calendar.name ?? null,
    title: event.summary ?? "(no title)",
    status: event.status ?? "confirmed",
    start: timeText(event.start),
    end: timeText(event.end),
    allDay: isAllDay(event.start),
    timeZone: event.start?.timeZone ?? event.end?.timeZone ?? null,
    busy: event.transparency !== "transparent",
    location: event.location ?? null,
    description: cut ? description.slice(0, MAX_DESCRIPTION_CHARS) : description,
    descriptionTruncated: cut,
    organizer: event.organizer ? { email: event.organizer.email ?? null, name: event.organizer.displayName ?? null } : null,
    isOrganizer: event.organizer?.self === true,
    myResponse: myResponse(event),
    attendees: guests(event).map((attendee) => ({
      email: attendee.email ?? null,
      name: attendee.displayName ?? null,
      response: attendee.responseStatus ?? "needsAction",
      organizer: attendee.organizer === true,
      optional: attendee.optional === true,
      you: attendee.self === true,
    })),
    attendeesOmitted: event.attendeesOmitted === true,
    meetLink: meetLink(event),
    link: event.htmlLink ?? null,
    recurrence: event.recurrence ?? null,
    recurringEventId: event.recurringEventId ?? null,
    originalStart: timeText(event.originalStartTime),
  };
}
