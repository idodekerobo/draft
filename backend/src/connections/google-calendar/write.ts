import { randomUUID } from "node:crypto";
import { CalendarApiError, type CalendarApi, type CalendarAttendee, type CalendarEvent, type CalendarEventBody, type CalendarEventTime, type CalendarListEntry } from "./api";
import { countOf, isRecurrenceLine, ruleOf, withCount, withUntil } from "./recurrence";
import { isAllDay, meetLink, renderEvent } from "./render";
import { addDays, addWall, hasOffset, isDay, isNaive, isTimeZone, utcRuleTime, wallClock, wallMs } from "./time";

export type EventScope = "this" | "series" | "following";
export type Rsvp = "accepted" | "declined" | "tentative";

export interface CreateEventInput {
  calendarId?: string;
  title: string;
  start: string;
  end?: string;
  timeZone?: string;
  allDay?: boolean;
  attendees?: string[];
  location?: string;
  description?: string;
  meet?: boolean;
  recurrence?: string[];
  emailGuests?: boolean;
}

export interface EditEventInput {
  eventId: string;
  calendarId?: string;
  scope?: EventScope;
  title?: string;
  start?: string;
  end?: string;
  timeZone?: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  addAttendees?: string[];
  removeAttendees?: string[];
  meet?: boolean;
  response?: Rsvp;
  emailGuests?: boolean;
}

export interface DeleteEventInput {
  eventId: string;
  calendarId?: string;
  scope?: EventScope;
  emailGuests?: boolean;
}

export interface WriteFailure { ok: false; code: string; message: string }
/** What a caller may not do. A routine runs with nobody watching, so it never emails guests and never splits a series that has guests. */
export interface WritePolicy { unattended?: boolean }

export type WriteResult = { ok: true; output: Record<string, unknown>; summary: string } | WriteFailure;

const refuse = (code: string, message: string): WriteFailure => ({ ok: false, code, message });
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_GUESTS = 100;
const FOLLOWING_WITH_GUESTS = "A routine cannot use scope following on an event with guests, because it resets their answers. Use this or series, or ask a person.";
const hasOtherGuests = (event: CalendarEvent) => Boolean(event.attendees?.some((attendee) => !attendee.self && !attendee.resource));
const NO_EMAIL_NOTE = "No email was sent, but the event is already on your guests' calendars. Pass emailGuests to email them.";

const sendUpdates = (emailGuests: boolean | undefined, hasGuests: boolean) => (emailGuests && hasGuests ? "all" as const : "none" as const);
const normalizeEmails = (emails: string[] | undefined) => [...new Set((emails ?? []).map((email) => email.trim().toLowerCase()))];
const badEmail = (emails: string[]) => emails.find((email) => !EMAIL.test(email));
const calendarOf = (calendarId: string, list?: CalendarListEntry[]) => {
  const entry = list?.find((item) => item.id === calendarId || (calendarId === "primary" && item.primary));
  return { id: entry?.id ?? calendarId, name: entry ? (entry.summaryOverride ?? entry.summary ?? entry.id) : undefined };
};

/** One start or end, from what the person typed. A time with no offset needs a time zone. */
function timeField(value: string, allDay: boolean, timeZone: string | undefined, label: string): CalendarEventTime | WriteFailure {
  if (allDay) return isDay(value) ? { date: value } : refuse("invalid_input", `${label} must be a date such as 2026-12-18 for an all-day event.`);
  if (hasOffset(value)) return { dateTime: value, ...(timeZone ? { timeZone } : {}) };
  if (isNaive(value)) return timeZone ? { dateTime: value.length === 16 ? `${value}:00` : value, timeZone } : refuse("invalid_input", `${label} has no offset, so timeZone is needed (for example America/New_York).`);
  return refuse("invalid_input", `${label} must be an ISO time with an offset or Z, or a local time with timeZone.`);
}
const isFailure = (value: CalendarEventTime | WriteFailure): value is WriteFailure => "ok" in value;

function checkZone(timeZone: string | undefined): WriteResult | null {
  return timeZone !== undefined && !isTimeZone(timeZone) ? refuse("invalid_input", `timeZone "${timeZone}" is not a time zone name such as America/New_York.`) : null;
}

const instantOf = (time: CalendarEventTime | undefined) => Date.parse(time?.dateTime ?? (time?.date ? `${time.date}T00:00:00Z` : ""));

function writableCalendar(list: CalendarListEntry[], calendarId: string): CalendarListEntry | WriteFailure {
  const entry = list.find((item) => item.id === calendarId || (calendarId === "primary" && item.primary));
  if (!entry) return refuse("calendar_not_found", "This calendar does not exist, or you cannot open it. connections.list shows your calendars.");
  if (entry.accessRole !== "owner" && entry.accessRole !== "writer") return refuse("calendar_read_only", `You can only read the calendar "${entry.summaryOverride ?? entry.summary ?? entry.id}". Choose one you can change; connections.list marks them writable.`);
  return entry;
}
const isCalendarFailure = (value: CalendarListEntry | WriteFailure): value is WriteFailure => "ok" in value;

export async function createEvent(api: CalendarApi, input: CreateEventInput): Promise<WriteResult> {
  const zoneProblem = checkZone(input.timeZone);
  if (zoneProblem) return zoneProblem;
  const guests = normalizeEmails(input.attendees);
  if (guests.length > MAX_GUESTS) return refuse("invalid_input", `An event takes at most ${MAX_GUESTS} guests.`);
  const bad = badEmail(guests);
  if (bad) return refuse("invalid_input", `"${bad}" is not an email address.`);
  if (input.recurrence?.some((line) => !isRecurrenceLine(line))) return refuse("invalid_input", "recurrence lines must start with RRULE:, EXRULE:, RDATE: or EXDATE:, for example RRULE:FREQ=WEEKLY;COUNT=10.");

  const calendarId = input.calendarId ?? "primary";
  const calendar = writableCalendar(await api.listCalendars(), calendarId);
  if (isCalendarFailure(calendar)) return calendar;
  const allDay = input.allDay === true;
  const timeZone = input.timeZone ?? calendar.timeZone;
  const end = input.end ?? (allDay && isDay(input.start) ? addDays(input.start, 1) : undefined);
  if (!end) return refuse("invalid_input", "end is required for an event with a time.");
  const start = timeField(input.start, allDay, timeZone, "start");
  if (isFailure(start)) return start;
  const finish = timeField(end, allDay, timeZone, "end");
  if (isFailure(finish)) return finish;
  if (instantOf(finish) <= instantOf(start) && !(allDay && instantOf(finish) === instantOf(start))) return refuse("invalid_input", "end must be after start.");
  if (input.recurrence?.length && !allDay && !(start.timeZone ?? timeZone)) return refuse("invalid_input", "A repeating event needs timeZone.");

  const body: CalendarEventBody = {
    summary: input.title, start: { ...start, ...(allDay ? {} : { timeZone: start.timeZone ?? timeZone }) }, end: { ...finish, ...(allDay ? {} : { timeZone: finish.timeZone ?? timeZone }) },
    ...(input.location ? { location: input.location } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(guests.length ? { attendees: guests.map((email) => ({ email })) } : {}),
    ...(input.recurrence?.length ? { recurrence: input.recurrence } : {}),
    ...(input.meet ? { conferenceData: { createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" as const } } } } : {}),
  };
  const emails = sendUpdates(input.emailGuests, guests.length > 0);
  const created = await api.insertEvent(calendarId, body, { sendUpdates: emails, meet: input.meet });
  return {
    ok: true,
    summary: "Created a calendar event",
    output: {
      provider: "google_calendar", event: renderEvent(created, calendarOf(calendarId, [calendar])), emailedGuests: emails === "all",
      ...(guests.length && emails === "none" ? { note: NO_EMAIL_NOTE } : {}),
    },
  };
}

interface Target {
  event: CalendarEvent;
  scope: EventScope;
  /** The event the scope acts on: the occurrence, or the series it belongs to. */
  isMaster: boolean;
  isInstance: boolean;
  isGuest: boolean;
}

async function resolveTarget(api: CalendarApi, calendarId: string, eventId: string, requested: EventScope | undefined): Promise<Target | WriteFailure> {
  const event = await api.getEvent(calendarId, eventId);
  if (event.status === "cancelled") return refuse("calendar_not_found", "This event was already deleted.");
  const isMaster = Boolean(event.recurrence);
  const isInstance = Boolean(event.recurringEventId);
  const scope = requested ?? (isMaster ? "series" : "this");
  if (!isMaster && !isInstance && scope !== "this") return refuse("invalid_input", "This event does not repeat, so scope can only be this.");
  if (isMaster && scope !== "series") return refuse("invalid_input", "This id is the whole series. Pass one occurrence's id from connections.search, or use scope series.");
  const isGuest = event.organizer?.self !== true && Boolean(event.attendees?.some((attendee) => attendee.self));
  return { event, scope, isMaster, isInstance, isGuest };
}
const isTargetFailure = (value: Target | WriteFailure): value is WriteFailure => "ok" in value;

const seriesId = (target: Target) => target.event.recurringEventId ?? target.event.id;

export async function editEvent(api: CalendarApi, input: EditEventInput, now: () => Date, policy: WritePolicy = {}): Promise<WriteResult> {
  const calendarId = input.calendarId ?? "primary";
  const zoneProblem = checkZone(input.timeZone);
  if (zoneProblem) return zoneProblem;
  const add = normalizeEmails(input.addAttendees);
  const remove = normalizeEmails(input.removeAttendees);
  const bad = badEmail([...add, ...remove]);
  if (bad) return refuse("invalid_input", `"${bad}" is not an email address.`);
  const changesFields = [input.title, input.start, input.end, input.allDay, input.location, input.description, input.meet].some((value) => value !== undefined) || add.length > 0 || remove.length > 0;
  if (input.response && changesFields) return refuse("invalid_input", "Change your answer in its own call: response cannot go with other changes.");
  if (!input.response && !changesFields) return refuse("invalid_input", "Nothing to change. Pass response, or a field such as title, start and end, location, description, addAttendees, removeAttendees or meet.");
  if ((input.start === undefined) !== (input.end === undefined)) return refuse("invalid_input", "To move an event, give start and end together.");

  const target = await resolveTarget(api, calendarId, input.eventId, input.scope);
  if (isTargetFailure(target)) return target;

  if (input.response) return rsvp(api, calendarId, target, input.response, input.emailGuests);
  if (target.isGuest) return refuse("guest_can_only_respond", "You are a guest on this event, so you can only change your answer (response). Ask the organizer to change anything else.");
  if (target.scope === "following") {
    const first = await firstOccurrence(api, calendarId, target);
    if (!first) return editFollowing(api, calendarId, target, input, add, remove, policy);
    target.scope = "series";
  }
  return editWhole(api, calendarId, target, input, add, remove, now);
}

async function rsvp(api: CalendarApi, calendarId: string, target: Target, response: Rsvp, emailGuests: boolean | undefined): Promise<WriteResult> {
  if (target.scope === "following") return refuse("invalid_input", "An answer applies to this occurrence or the whole series. scope following is not supported for response.");
  const self = target.event.attendees?.find((attendee) => attendee.self);
  if (!self?.email) return refuse("not_a_guest", "You are not a guest on this event, so there is no answer to give.");
  const id = target.scope === "series" ? seriesId(target) : target.event.id;
  const updated = await api.patchEvent(calendarId, id, { attendees: [{ email: self.email, responseStatus: response }], attendeesOmitted: true }, { sendUpdates: sendUpdates(emailGuests, true) });
  return {
    ok: true,
    summary: `Answered ${response}`,
    output: { provider: "google_calendar", event: renderEvent({ ...target.event, ...updated, attendees: target.event.attendees?.map((attendee) => (attendee.self ? { ...attendee, responseStatus: response } : attendee)) }, calendarOf(calendarId)), answered: response, scope: target.scope },
  };
}

/** True when the occurrence is the first of its series, so "this and following" means the whole series. */
async function firstOccurrence(api: CalendarApi, calendarId: string, target: Target): Promise<boolean> {
  const master = await api.getEvent(calendarId, seriesId(target));
  return instantOf(target.event.originalStartTime ?? target.event.start) <= instantOf(master.start);
}

type Changes = Pick<EditEventInput, "title" | "start" | "end" | "timeZone" | "allDay" | "location" | "description" | "meet">;

function applyAttendees(base: CalendarEvent, add: string[], remove: string[]): CalendarAttendee[] | undefined {
  if (!add.length && !remove.length) return base.attendees;
  const kept = (base.attendees ?? []).filter((attendee) => !remove.includes((attendee.email ?? "").toLowerCase()));
  const have = new Set(kept.map((attendee) => (attendee.email ?? "").toLowerCase()));
  return [...kept, ...add.filter((email) => !have.has(email)).map((email) => ({ email }))];
}

/** The event with the typed changes applied. The times are the ones the event itself has, or a move given as start and end. */
function applyChanges(base: CalendarEvent, changes: Changes, add: string[], remove: string[], times: { start: CalendarEventTime; end: CalendarEventTime } | null): CalendarEventBody {
  const { id: _id, etag: _etag, htmlLink: _link, iCalUID: _uid, hangoutLink: _hangout, ...rest } = base;
  const body: CalendarEventBody = { ...rest } as CalendarEventBody;
  if (changes.title !== undefined) body.summary = changes.title;
  if (changes.location !== undefined) body.location = changes.location;
  if (changes.description !== undefined) body.description = changes.description;
  if (times) {
    body.start = times.start;
    body.end = times.end;
  }
  const attendees = applyAttendees(base, add, remove);
  if (attendees) body.attendees = attendees;
  if (changes.meet && !meetLink(base)) body.conferenceData = { createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } } };
  return body;
}

/** The new times typed for one occurrence, in the event's own zone. */
function movedTimes(event: CalendarEvent, changes: Changes): { start: CalendarEventTime; end: CalendarEventTime } | WriteFailure | null {
  if (changes.start === undefined || changes.end === undefined) return null;
  const allDay = changes.allDay ?? isAllDay(event.start);
  const timeZone = changes.timeZone ?? event.start?.timeZone;
  const start = timeField(changes.start, allDay, timeZone, "start");
  if (isFailure(start)) return start;
  const end = timeField(changes.end, allDay, timeZone, "end");
  if (isFailure(end)) return end;
  if (instantOf(end) <= instantOf(start)) return refuse("invalid_input", "end must be after start.");
  return { start, end };
}
const isMoveFailure = (value: ReturnType<typeof movedTimes>): value is WriteFailure => value !== null && "ok" in value;

/** Moves the series' first times by the same wall-clock amount one occurrence moved. */
function shiftedSeriesTimes(master: CalendarEvent, instance: CalendarEvent, moved: { start: CalendarEventTime; end: CalendarEventTime }): { start: CalendarEventTime; end: CalendarEventTime } | WriteFailure {
  if (isAllDay(master.start)) {
    if (!moved.start.date || !moved.end.date || !instance.start?.date || !instance.end?.date || !master.start?.date || !master.end?.date) return refuse("invalid_input", "start and end must be dates for an all-day series.");
    const startDays = (Date.parse(`${moved.start.date}T00:00:00Z`) - Date.parse(`${instance.start.date}T00:00:00Z`)) / 86_400_000;
    const endDays = (Date.parse(`${moved.end.date}T00:00:00Z`) - Date.parse(`${instance.end.date}T00:00:00Z`)) / 86_400_000;
    return { start: { date: addDays(master.start.date, startDays) }, end: { date: addDays(master.end.date, endDays) } };
  }
  const timeZone = master.start?.timeZone ?? instance.start?.timeZone;
  if (!timeZone) return refuse("invalid_input", "This series has no time zone, so its times cannot be shifted. Pass timeZone.");
  const wallOf = (time: CalendarEventTime) => (hasOffset(time.dateTime ?? "") ? wallClock(new Date(time.dateTime!), timeZone) : time.dateTime!);
  const shift = (masterTime: CalendarEventTime | undefined, from: CalendarEventTime | undefined, to: CalendarEventTime) => {
    if (!masterTime?.dateTime || !from?.dateTime || !to.dateTime) return null;
    return { dateTime: addWall(wallOf(masterTime), wallMs(wallOf(to)) - wallMs(wallOf(from))), timeZone };
  };
  const start = shift(master.start, instance.start, moved.start);
  const end = shift(master.end, instance.end, moved.end);
  return start && end ? { start, end } : refuse("invalid_input", "Could not work out the new times for the series.");
}

const IMPLIES_TIME_OR_TEXT = (changes: Changes) => ({ time: changes.start !== undefined, title: changes.title !== undefined, location: changes.location !== undefined, description: changes.description !== undefined });

/** How many later occurrences carry a change of their own that this edit of the whole series overwrites. */
async function countExceptions(api: CalendarApi, calendarId: string, master: CalendarEvent, changes: Changes, now: Date): Promise<number> {
  const touched = IMPLIES_TIME_OR_TEXT(changes);
  if (!Object.values(touched).some(Boolean)) return 0;
  const instances = await api.listInstances(calendarId, master.id, { timeMin: now.toISOString() });
  return instances.filter((instance) =>
    instance.status !== "cancelled" && (
      (touched.time && instantOf(instance.start) !== instantOf(instance.originalStartTime)) ||
      (touched.title && instance.summary !== master.summary) ||
      (touched.location && (instance.location ?? "") !== (master.location ?? "")) ||
      (touched.description && (instance.description ?? "") !== (master.description ?? ""))
    )).length;
}

async function putWithRetry(api: CalendarApi, calendarId: string, eventId: string, build: (current: CalendarEvent) => CalendarEventBody, options: { sendUpdates: "all" | "none"; meet: boolean }): Promise<CalendarEvent> {
  let current = await api.getEvent(calendarId, eventId);
  try {
    return await api.updateEvent(calendarId, eventId, build(current), current.etag, options);
  } catch (cause) {
    if (!(cause instanceof CalendarApiError) || cause.code !== "conflict") throw cause;
    current = await api.getEvent(calendarId, eventId);
    return api.updateEvent(calendarId, eventId, build(current), current.etag, options);
  }
}

async function editWhole(api: CalendarApi, calendarId: string, target: Target, input: EditEventInput, add: string[], remove: string[], now: () => Date): Promise<WriteResult> {
  const series = target.scope === "series";
  const wholeSeries = series && !target.isMaster ? await api.getEvent(calendarId, seriesId(target)) : null;
  const subject = wholeSeries ?? target.event;
  const moved = movedTimes(target.event, input);
  if (isMoveFailure(moved)) return moved;
  let times = moved;
  if (moved && wholeSeries) {
    const shifted = shiftedSeriesTimes(wholeSeries, target.event, moved);
    if ("ok" in shifted) return shifted;
    times = shifted;
  }
  const hasGuests = Boolean(subject.attendees?.some((attendee) => !attendee.self && !attendee.resource)) || add.length > 0;
  const emails = sendUpdates(input.emailGuests, hasGuests);
  const exceptions = series ? await countExceptions(api, calendarId, subject, input, now()) : 0;
  const updated = await putWithRetry(api, calendarId, subject.id, (current) => applyChanges(current, input, add, remove, times), { sendUpdates: emails, meet: Boolean(input.meet) || Boolean(meetLink(subject)) });
  return {
    ok: true,
    summary: "Changed a calendar event",
    output: {
      provider: "google_calendar", event: renderEvent(updated, calendarOf(calendarId)), scope: target.scope, emailedGuests: emails === "all",
      ...(exceptions > 0 ? { exceptionsReplaced: exceptions, note: `${exceptions} later ${exceptions === 1 ? "occurrence" : "occurrences"} that had been changed one by one now match the series.` } : {}),
      ...(hasGuests && emails === "none" ? { guestNote: NO_EMAIL_NOTE } : {}),
    },
  };
}

/** The series' own rule cut so it ends just before an occurrence. */
async function cutSeries(api: CalendarApi, calendarId: string, master: CalendarEvent, occurrenceStart: CalendarEventTime, emails: "all" | "none"): Promise<string[]> {
  const allDay = isAllDay(master.start);
  const until = allDay ? addDays(occurrenceStart.date!, -1).replaceAll("-", "") : utcRuleTime(new Date(instantOf(occurrenceStart) - 1000));
  const recurrence = withUntil(master.recurrence ?? [], until);
  await api.patchEvent(calendarId, master.id, { recurrence }, { sendUpdates: emails });
  return recurrence;
}

async function editFollowing(api: CalendarApi, calendarId: string, target: Target, input: EditEventInput, add: string[], remove: string[], policy: WritePolicy): Promise<WriteResult> {
  const master = await api.getEvent(calendarId, seriesId(target));
  if (policy.unattended && (hasOtherGuests(master) || add.length > 0)) return refuse("not_permitted", FOLLOWING_WITH_GUESTS);
  const rule = ruleOf(master.recurrence ?? []);
  if (!rule) return refuse("invalid_input", "This series has no repeat rule that can be split.");
  const occurrence = target.event;
  const originalStart = occurrence.originalStartTime ?? occurrence.start!;
  const moved = movedTimes(occurrence, input);
  if (isMoveFailure(moved)) return moved;
  const times = moved ?? { start: occurrence.start!, end: occurrence.end! };
  const allDay = isAllDay(times.start);
  const timeZone = times.start.timeZone ?? master.start?.timeZone;
  if (!allDay && !timeZone) return refuse("invalid_input", "A repeating event needs a time zone. Pass timeZone.");

  let recurrence = master.recurrence ?? [];
  const count = countOf(rule);
  if (count !== null) {
    const before = (await api.listInstances(calendarId, master.id, { timeMax: new Date(instantOf(originalStart)).toISOString() })).filter((item) => item.status !== "cancelled" && instantOf(item.start) < instantOf(originalStart)).length;
    if (count - before < 1) return refuse("invalid_input", "No occurrences are left from this one on.");
    recurrence = withCount(recurrence, count - before);
  }
  const guestsBefore = applyAttendees(master, add, remove) ?? [];
  const guests = guestsBefore.filter((attendee) => !attendee.self || attendee.organizer !== true).map(({ email, displayName, optional, resource }) => ({ email, displayName, optional, resource }));
  const hasGuests = guests.some((attendee) => !attendee.resource);
  const emails = sendUpdates(input.emailGuests, hasGuests);
  const withMeet = Boolean(input.meet) || Boolean(meetLink(master));
  const body: CalendarEventBody = {
    summary: input.title ?? master.summary, description: input.description ?? master.description, location: input.location ?? master.location,
    start: { ...times.start, ...(allDay ? {} : { timeZone }) }, end: { ...times.end, ...(allDay ? {} : { timeZone }) },
    recurrence, transparency: master.transparency, ...(guests.length ? { attendees: guests } : {}),
    ...(withMeet ? { conferenceData: { createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" as const } } } } : {}),
  };
  const created = await api.insertEvent(calendarId, body, { sendUpdates: emails, meet: withMeet });
  try {
    await cutSeries(api, calendarId, master, originalStart, emails);
  } catch (cause) {
    await api.deleteEvent(calendarId, created.id, { sendUpdates: "none" }).catch(() => undefined);
    throw cause;
  }
  return {
    ok: true,
    summary: "Changed this and following calendar events",
    output: {
      provider: "google_calendar", event: renderEvent(created, calendarOf(calendarId)), scope: "following", emailedGuests: emails === "all",
      newSeriesId: created.id, oldSeriesId: master.id,
      note: `Occurrences from this one on are now a new series (${created.id}), and the earlier ones stay in the old series (${master.id}). Later occurrences that had been changed one by one start fresh.${hasGuests ? " Guests' answers reset to needs action." : ""}`,
      ...(hasGuests && emails === "none" ? { guestNote: NO_EMAIL_NOTE } : {}),
    },
  };
}

export async function deleteEvent(api: CalendarApi, input: DeleteEventInput, policy: WritePolicy = {}): Promise<WriteResult> {
  const calendarId = input.calendarId ?? "primary";
  const target = await resolveTarget(api, calendarId, input.eventId, input.scope);
  if (isTargetFailure(target)) return target;
  const hasGuests = Boolean(target.event.attendees?.some((attendee) => !attendee.self && !attendee.resource));
  const emails = sendUpdates(input.emailGuests, hasGuests);

  if (target.isGuest) {
    if (target.scope === "following") return refuse("invalid_input", "You are a guest, so you can decline this occurrence or the whole series. scope following is not supported.");
    await api.deleteEvent(calendarId, target.scope === "series" ? seriesId(target) : target.event.id, { sendUpdates: emails });
    return { ok: true, summary: "Declined a calendar event", output: { provider: "google_calendar", deleted: true, declined: true, scope: target.scope, note: "You are a guest, so this declined the event and removed it from your calendar. The organizer still has it." } };
  }
  if (target.scope === "following") {
    if (!(await firstOccurrence(api, calendarId, target))) {
      const master = await api.getEvent(calendarId, seriesId(target));
      if (policy.unattended && hasOtherGuests(master)) return refuse("not_permitted", FOLLOWING_WITH_GUESTS);
      await cutSeries(api, calendarId, master, target.event.originalStartTime ?? target.event.start!, emails);
      return { ok: true, summary: "Deleted this and following calendar events", output: { provider: "google_calendar", deleted: true, scope: "following", emailedGuests: emails === "all", seriesId: master.id } };
    }
    target.scope = "series";
  }
  await api.deleteEvent(calendarId, target.scope === "series" ? seriesId(target) : target.event.id, { sendUpdates: emails });
  return {
    ok: true,
    summary: "Deleted a calendar event",
    output: { provider: "google_calendar", deleted: true, scope: target.scope, emailedGuests: emails === "all", ...(hasGuests && emails === "none" ? { guestNote: "No email was sent, but the event is gone from your guests' calendars. Pass emailGuests to email them." } : {}) },
  };
}
