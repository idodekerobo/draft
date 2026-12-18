import { describe, expect, it } from "bun:test";
import { CalendarApiError, type CalendarApi, type CalendarEvent, type CalendarEventBody, type CalendarListEntry, type WriteOptions } from "../../connections/google-calendar/api";
import { createEvent, deleteEvent, editEvent } from "../../connections/google-calendar/write";

const NOW = () => new Date("2026-12-18T12:00:00Z");
const CALENDARS: CalendarListEntry[] = [
  { id: "me@example.com", summary: "Me", primary: true, accessRole: "owner", timeZone: "America/New_York" },
  { id: "team@example.com", summary: "Team", accessRole: "reader", timeZone: "UTC" },
];

type Call = { method: string; calendarId?: string; eventId?: string; body?: CalendarEventBody; options?: Partial<WriteOptions>; etag?: string };

/** An in-memory Calendar. It keeps what a test seeds, and records every write. */
function fakeApi(events: CalendarEvent[], options: { conflictOnce?: boolean; failCut?: boolean; instances?: CalendarEvent[] } = {}) {
  const calls: Call[] = [];
  const store = new Map(events.map((event) => [event.id, structuredClone(event)]));
  let conflicts = options.conflictOnce ? 1 : 0;
  const api: CalendarApi = {
    listCalendars: async () => CALENDARS,
    listEvents: async () => ({ events: [] }),
    getEvent: async (_calendar, id) => {
      const event = store.get(id);
      if (!event) throw new CalendarApiError("missing", "not_found", 404);
      return structuredClone(event);
    },
    listInstances: async () => options.instances ?? [],
    insertEvent: async (calendarId, body, writeOptions) => {
      calls.push({ method: "insert", calendarId, body, options: writeOptions });
      const created = { id: `new-${calls.length}`, ...body, etag: "e-new" } as CalendarEvent;
      store.set(created.id, created);
      return created;
    },
    updateEvent: async (calendarId, eventId, body, etag, writeOptions) => {
      calls.push({ method: "update", calendarId, eventId, body, etag, options: writeOptions });
      if (conflicts > 0) {
        conflicts -= 1;
        store.get(eventId)!.etag = "fresh";
        throw new CalendarApiError("stale", "conflict", 412);
      }
      return { id: eventId, ...body } as CalendarEvent;
    },
    patchEvent: async (calendarId, eventId, body, writeOptions) => {
      calls.push({ method: "patch", calendarId, eventId, body, options: writeOptions });
      if (options.failCut && body.recurrence) throw new CalendarApiError("boom", "request_failed", 500);
      return { id: eventId, ...store.get(eventId), ...body } as CalendarEvent;
    },
    deleteEvent: async (calendarId, eventId, writeOptions) => { calls.push({ method: "delete", calendarId, eventId, options: writeOptions }); },
  };
  return { api, calls };
}

const at = (dateTime: string, timeZone = "America/New_York") => ({ dateTime, timeZone });
const me = { email: "me@example.com", self: true, organizer: true, responseStatus: "accepted" as const };
const ada = { email: "ada@example.com", responseStatus: "accepted" as const };
const single: CalendarEvent = { id: "one", etag: "e1", summary: "Review", start: at("2026-12-20T10:00:00-05:00"), end: at("2026-12-20T11:00:00-05:00"), organizer: { email: "me@example.com", self: true }, attendees: [me, ada] };
const master: CalendarEvent = { id: "series", etag: "m1", summary: "Standup", start: at("2026-12-01T10:00:00-05:00"), end: at("2026-12-01T10:15:00-05:00"), recurrence: ["RRULE:FREQ=DAILY;COUNT=20"], organizer: { email: "me@example.com", self: true }, attendees: [me, ada] };
const instance = (day: string, extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: `series_${day.replaceAll("-", "")}T150000Z`, etag: `i-${day}`, summary: "Standup", recurringEventId: "series",
  start: at(`${day}T10:00:00-05:00`), end: at(`${day}T10:15:00-05:00`), originalStartTime: at(`${day}T10:00:00-05:00`),
  organizer: { email: "me@example.com", self: true }, attendees: [me, ada], ...extra,
});
const guestEvent: CalendarEvent = { id: "invite", etag: "g1", summary: "Offsite", start: at("2026-12-22T09:00:00-05:00"), end: at("2026-12-22T10:00:00-05:00"), organizer: { email: "boss@example.com" }, attendees: [{ email: "boss@example.com", organizer: true, responseStatus: "accepted" }, { email: "me@example.com", self: true, responseStatus: "needsAction" }] };

const failed = (result: Awaited<ReturnType<typeof createEvent>>) => (result.ok ? null : result.code);

describe("create", () => {
  it("makes a timed event in the calendar's zone, with no email by default, and says the guests still see it", async () => {
    const { api, calls } = fakeApi([]);
    const result = await createEvent(api, { title: "Lunch", start: "2026-12-21T12:00:00", end: "2026-12-21T13:00:00", attendees: ["Ada@Example.com", "ada@example.com"], meet: true });
    expect(result.ok).toBe(true);
    expect(calls[0]).toMatchObject({ method: "insert", calendarId: "primary", options: { sendUpdates: "none", meet: true }, body: {
      summary: "Lunch", start: { dateTime: "2026-12-21T12:00:00", timeZone: "America/New_York" }, attendees: [{ email: "ada@example.com" }],
      conferenceData: { createRequest: { conferenceSolutionKey: { type: "hangoutsMeet" } } },
    } });
    expect(result.ok && result.output).toMatchObject({ emailedGuests: false, note: expect.stringContaining("No email was sent") });
  });

  it("emails guests only when asked", async () => {
    const { api, calls } = fakeApi([]);
    await createEvent(api, { title: "Lunch", start: "2026-12-21T12:00:00Z", end: "2026-12-21T13:00:00Z", attendees: ["ada@example.com"], emailGuests: true });
    expect(calls[0]!.options).toMatchObject({ sendUpdates: "all" });
    const lone = fakeApi([]);
    await createEvent(lone.api, { title: "Solo", start: "2026-12-21T12:00:00Z", end: "2026-12-21T13:00:00Z", emailGuests: true });
    expect(lone.calls[0]!.options).toMatchObject({ sendUpdates: "none" });
  });

  it("makes an all-day event that ends the next day by default, and a repeating one", async () => {
    const { api, calls } = fakeApi([]);
    await createEvent(api, { title: "Holiday", start: "2026-12-25", allDay: true });
    expect(calls[0]!.body).toMatchObject({ start: { date: "2026-12-25" }, end: { date: "2026-12-26" } });
    await createEvent(api, { title: "Weekly", start: "2026-12-21T09:00:00Z", end: "2026-12-21T09:30:00Z", recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] });
    expect(calls[1]!.body).toMatchObject({ recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"], start: { timeZone: "America/New_York" } });
  });

  it("refuses bad input before calling Google", async () => {
    const { api, calls } = fakeApi([]);
    expect(failed(await createEvent(api, { title: "x", start: "2026-12-21T12:00:00Z" }))).toBe("invalid_input");
    expect(failed(await createEvent(api, { title: "x", start: "2026-12-21T13:00:00Z", end: "2026-12-21T12:00:00Z" }))).toBe("invalid_input");
    expect(failed(await createEvent(api, { title: "x", start: "tomorrow", end: "later" }))).toBe("invalid_input");
    expect(failed(await createEvent(api, { title: "x", start: "2026-12-21T12:00:00Z", end: "2026-12-21T13:00:00Z", attendees: ["not-an-email"] }))).toBe("invalid_input");
    expect(failed(await createEvent(api, { title: "x", start: "2026-12-21T12:00:00Z", end: "2026-12-21T13:00:00Z", timeZone: "Mars/Base" }))).toBe("invalid_input");
    expect(failed(await createEvent(api, { title: "x", start: "2026-12-21T12:00:00Z", end: "2026-12-21T13:00:00Z", recurrence: ["FREQ=DAILY"] }))).toBe("invalid_input");
    expect(failed(await createEvent(api, { title: "x", calendarId: "team@example.com", start: "2026-12-21T12:00:00Z", end: "2026-12-21T13:00:00Z" }))).toBe("calendar_read_only");
    expect(failed(await createEvent(api, { title: "x", calendarId: "ghost@example.com", start: "2026-12-21T12:00:00Z", end: "2026-12-21T13:00:00Z" }))).toBe("calendar_not_found");
    expect(calls).toEqual([]);
  });
});

describe("edit one event", () => {
  it("replaces the event with the etag it read, keeps guests, and adds and removes guests in one full list", async () => {
    const { api, calls } = fakeApi([single]);
    const result = await editEvent(api, { eventId: "one", title: "Planning", addAttendees: ["bo@example.com"], removeAttendees: ["ADA@example.com"] }, NOW);
    expect(result.ok).toBe(true);
    expect(calls[0]).toMatchObject({ method: "update", eventId: "one", etag: "e1", options: { sendUpdates: "none" } });
    expect(calls[0]!.body).toMatchObject({ summary: "Planning", attendees: [me, { email: "bo@example.com" }] });
  });

  it("reads again and retries once when the etag is stale", async () => {
    const { api, calls } = fakeApi([single], { conflictOnce: true });
    const result = await editEvent(api, { eventId: "one", location: "Room 4" }, NOW);
    expect(result.ok).toBe(true);
    expect(calls.map((call) => [call.method, call.etag])).toEqual([["update", "e1"], ["update", "fresh"]]);
  });

  it("moves an event only when start and end come together", async () => {
    const { api, calls } = fakeApi([single]);
    expect(failed(await editEvent(api, { eventId: "one", start: "2026-12-20T12:00:00-05:00" }, NOW))).toBe("invalid_input");
    await editEvent(api, { eventId: "one", start: "2026-12-20T12:00:00-05:00", end: "2026-12-20T13:00:00-05:00" }, NOW);
    expect(calls[0]!.body).toMatchObject({ start: { dateTime: "2026-12-20T12:00:00-05:00" }, end: { dateTime: "2026-12-20T13:00:00-05:00" } });
  });

  it("refuses an empty change, and a scope on an event that does not repeat", async () => {
    const { api } = fakeApi([single]);
    expect(failed(await editEvent(api, { eventId: "one" }, NOW))).toBe("invalid_input");
    expect(failed(await editEvent(api, { eventId: "one", title: "x", scope: "series" }, NOW))).toBe("invalid_input");
  });
});

describe("answering an invitation", () => {
  it("patches only the person's own entry and leaves the other guests alone", async () => {
    const { api, calls } = fakeApi([guestEvent]);
    const result = await editEvent(api, { eventId: "invite", response: "accepted" }, NOW);
    expect(result.ok).toBe(true);
    expect(calls).toMatchObject([{ method: "patch", eventId: "invite", body: { attendees: [{ email: "me@example.com", responseStatus: "accepted" }], attendeesOmitted: true }, options: { sendUpdates: "none" } }]);
  });

  it("lets a guest change nothing else, and refuses a response with other changes", async () => {
    const { api, calls } = fakeApi([guestEvent, single]);
    expect(failed(await editEvent(api, { eventId: "invite", title: "Mine now" }, NOW))).toBe("guest_can_only_respond");
    expect(failed(await editEvent(api, { eventId: "one", response: "declined", title: "x" }, NOW))).toBe("invalid_input");
    expect(calls).toEqual([]);
  });

  it("answers for one occurrence, or for the series by its own id", async () => {
    const guestInstance = instance("2026-12-21", { organizer: { email: "boss@example.com" }, attendees: [{ email: "me@example.com", self: true, responseStatus: "needsAction" }] });
    const { api, calls } = fakeApi([guestInstance]);
    await editEvent(api, { eventId: guestInstance.id, response: "tentative" }, NOW);
    await editEvent(api, { eventId: guestInstance.id, response: "tentative", scope: "series" }, NOW);
    expect(calls.map((call) => call.eventId)).toEqual([guestInstance.id, "series"]);
    expect(failed(await editEvent(api, { eventId: guestInstance.id, response: "tentative", scope: "following" }, NOW))).toBe("invalid_input");
  });
});

describe("edit a series", () => {
  it("shifts the series' first times by the wall-clock amount one occurrence moved", async () => {
    const day = instance("2026-12-10");
    const { api, calls } = fakeApi([master, day]);
    const result = await editEvent(api, { eventId: day.id, scope: "series", start: "2026-12-10T11:00:00-05:00", end: "2026-12-10T11:15:00-05:00" }, NOW);
    expect(result.ok).toBe(true);
    expect(calls[0]).toMatchObject({ method: "update", eventId: "series", body: { start: { dateTime: "2026-12-01T11:00:00", timeZone: "America/New_York" }, end: { dateTime: "2026-12-01T11:15:00" } } });
  });

  it("says how many later occurrences changed one by one were overwritten", async () => {
    const day = instance("2026-12-19");
    const moved = instance("2026-12-20", { start: at("2026-12-20T14:00:00-05:00") });
    const renamed = instance("2026-12-21", { summary: "Special" });
    const { api } = fakeApi([master, day], { instances: [instance("2026-12-19"), moved, renamed] });
    const renamedOnly = await editEvent(api, { eventId: day.id, scope: "series", title: "Daily sync" }, NOW);
    expect(renamedOnly.ok && renamedOnly.output).toMatchObject({ exceptionsReplaced: 1 });
    const withTime = await editEvent(api, { eventId: day.id, scope: "series", title: "Daily sync", start: "2026-12-19T11:00:00-05:00", end: "2026-12-19T11:15:00-05:00" }, NOW);
    expect(withTime.ok && withTime.output).toMatchObject({ exceptionsReplaced: 2 });
  });

  it("refuses scope this on the series' own id", async () => {
    const { api } = fakeApi([master]);
    expect(failed(await editEvent(api, { eventId: "series", scope: "this", title: "x" }, NOW))).toBe("invalid_input");
    expect(failed(await editEvent(api, { eventId: "series", scope: "following", title: "x" }, NOW))).toBe("invalid_input");
  });
});

describe("edit this and following", () => {
  it("stops an unattended caller from splitting a series that has guests", async () => {
    const day = instance("2026-12-10");
    const { api, calls } = fakeApi([master, day], { instances: [instance("2026-12-09")] });
    const result = await editEvent(api, { eventId: day.id, scope: "following", title: "x" }, NOW, { unattended: true });
    expect(failed(result)).toBe("not_permitted");
    expect(calls.filter((call) => call.method !== "get")).toHaveLength(0);
  });

  it("starts a new series, then cuts the old one just before the occurrence, turning a COUNT into what is left", async () => {
    const day = instance("2026-12-10");
    const before = Array.from({ length: 9 }, (_, index) => instance(`2026-12-0${index + 1}`));
    const { api, calls } = fakeApi([master, day], { instances: before });
    const result = await editEvent(api, { eventId: day.id, scope: "following", title: "Daily sync" }, NOW);
    expect(result.ok).toBe(true);
    expect(calls[0]).toMatchObject({ method: "insert", body: { summary: "Daily sync", recurrence: ["RRULE:FREQ=DAILY;COUNT=11"], attendees: [{ email: "ada@example.com" }] } });
    expect(calls[1]).toMatchObject({ method: "patch", eventId: "series", body: { recurrence: ["RRULE:FREQ=DAILY;UNTIL=20261210T145959Z"] } });
    expect(result.ok && result.output.note).toContain("answers reset to needs action");
  });

  it("removes the new series again when the old one cannot be cut", async () => {
    const day = instance("2026-12-10");
    const { api, calls } = fakeApi([master, day], { failCut: true });
    await expect(editEvent(api, { eventId: day.id, scope: "following", title: "x" }, NOW)).rejects.toThrow();
    expect(calls.map((call) => call.method)).toEqual(["insert", "patch", "delete"]);
  });

  it("treats the first occurrence as the whole series", async () => {
    const first = instance("2026-12-01");
    const { api, calls } = fakeApi([master, first]);
    const result = await editEvent(api, { eventId: first.id, scope: "following", title: "Daily sync" }, NOW);
    expect(result.ok && result.output.scope).toBe("series");
    expect(calls.map((call) => [call.method, call.eventId])).toEqual([["update", "series"]]);
  });
});

describe("delete", () => {
  it("deletes one occurrence, the whole series, or a single event, by id", async () => {
    const day = instance("2026-12-10");
    const { api, calls } = fakeApi([master, day, single]);
    await deleteEvent(api, { eventId: day.id });
    await deleteEvent(api, { eventId: day.id, scope: "series" });
    await deleteEvent(api, { eventId: "one", emailGuests: true });
    expect(calls.map((call) => [call.method, call.eventId, call.options?.sendUpdates])).toEqual([["delete", day.id, "none"], ["delete", "series", "none"], ["delete", "one", "all"]]);
  });

  it("cuts the series before an occurrence for this and following", async () => {
    const day = instance("2026-12-10");
    const { api, calls } = fakeApi([master, day]);
    const result = await deleteEvent(api, { eventId: day.id, scope: "following" });
    expect(result.ok).toBe(true);
    expect(calls).toMatchObject([{ method: "patch", eventId: "series", body: { recurrence: ["RRULE:FREQ=DAILY;UNTIL=20261210T145959Z"] } }]);
  });

  it("deletes the whole series when this and following starts at the first occurrence", async () => {
    const first = instance("2026-12-01");
    const { api, calls } = fakeApi([master, first]);
    await deleteEvent(api, { eventId: first.id, scope: "following" });
    expect(calls.map((call) => [call.method, call.eventId])).toEqual([["delete", "series"]]);
  });

  it("says a guest's delete declined the event", async () => {
    const { api, calls } = fakeApi([guestEvent]);
    const result = await deleteEvent(api, { eventId: "invite" });
    expect(result.ok && result.output).toMatchObject({ declined: true, deleted: true });
    expect(calls[0]).toMatchObject({ method: "delete", eventId: "invite" });
    expect(calls).toHaveLength(1);
  });

  it("refuses an event that is already gone", async () => {
    const { api } = fakeApi([{ ...single, status: "cancelled" }]);
    expect(failed(await deleteEvent(api, { eventId: "one" }))).toBe("calendar_not_found");
  });
});
