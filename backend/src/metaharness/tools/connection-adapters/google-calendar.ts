import { createHash } from "node:crypto";
import { callerRun, findToolPermission } from "draft-core/tools";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCaller } from "draft-core/tools";
import { googleOAuthSettings, type GoogleOAuthSettings } from "../../../config";
import { recordError } from "../../../errors/record-error";
import { calendarAccessFor } from "../../../connections/google-calendar/access";
import { CalendarApiError, type CalendarApi, type CalendarEvent, type CalendarListEntry } from "../../../connections/google-calendar/api";
import { renderEvent, renderEventSummary, startMs } from "../../../connections/google-calendar/render";
import { createEvent, deleteEvent, editEvent, type WritePolicy, type WriteResult } from "../../../connections/google-calendar/write";
import { countRunToolCalls } from "../../../people/limits";
import { refuse, type ToolHandlerResult } from "../tool-registry";
import type { ConnectionAdapter, ConnectionVerb, CreateInput, DeleteInput, EditInput, ProviderAction, ReadInput, SearchInput } from "./types";

export interface CalendarToolDeps {
  fetch?: typeof fetch;
  settings?: () => GoogleOAuthSettings | null;
  now?: () => Date;
  /** Tests count a run's earlier calls without a database. */
  countCalls?: (runId: string, tool: string, provider: string) => Promise<number>;
}

type WriteVerb = Extract<ConnectionVerb, "create" | "edit" | "delete">;
const DEFAULT_CAPS: Record<WriteVerb, number> = { create: 10, edit: 20, delete: 10 };

const DEFAULT_LIMIT = 20;
const CALENDAR_CONCURRENCY = 3;

interface SearchCursor { v: 1; sig: string; after: number; seen: string[] }

const encodeCursor = (value: SearchCursor) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

function decodeCursor(value: string, sig: string): SearchCursor | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<SearchCursor>;
    if (parsed.v !== 1 || parsed.sig !== sig || !Number.isFinite(parsed.after) || !Array.isArray(parsed.seen)) return null;
    return parsed as SearchCursor;
  } catch {
    return null;
  }
}

const invalidCursor = () => refuse("invalid_cursor", "That cursor isn't one this search returned. Pass nextCursor from the previous page with the same query, since, until and calendarId.");

/** A date alone means that day in UTC. A date and time needs an offset or Z. Returns null when it is neither. */
function parseTime(value: string): Date | null {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : /(Z|[+-]\d{2}:?\d{2})$/i.test(value) ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const CALENDAR_ACTIONS: ReadonlyArray<ProviderAction> = [
  {
    verb: "search",
    description: "List the events of the person you work for in a time window, across all their calendars, or search them by words. Events that overlap the window are included, in start order. Nothing is stored.",
    fields: {
      since: "ISO time with an offset or Z, or a date (that day in UTC). Default: now",
      until: "ISO time or date, end of the window (optional)",
      query: "Words in the title, description, location or a guest's email (optional)",
      calendarId: "Only this calendar (optional; connections.list shows them)",
      limit: "1 to 50 (optional, default 20)",
      cursor: "nextCursor of the previous page (optional)",
    },
  },
  {
    verb: "read",
    description: "Read one event found with search: guests and their answers, your own answer, Meet link, repeat rule and description.",
    fields: { eventId: "From connections.search (an id of one occurrence of a repeating event works too)", calendarId: "The calendarId the search result shows (default: primary)" },
  },
  {
    verb: "create",
    description: "Create an event on one of your calendars, with guests, a Meet link or a repeat rule. Guests see it on their calendars at once; pass emailGuests to also email them.",
    fields: {
      type: "event",
      title: "The event's title",
      start: "ISO time with an offset or Z, or a local time with timeZone; a date for an all-day event",
      end: "Same form as start. For an all-day event, the day after the last day (default: the next day)",
      timeZone: "IANA name such as America/New_York. Default: the calendar's zone",
      allDay: "true for a date-only event",
      attendees: "Guest email addresses (optional)",
      location: "optional",
      description: "optional",
      meet: "true to add a Google Meet link (optional)",
      recurrence: "Repeat lines such as RRULE:FREQ=WEEKLY;COUNT=10 (optional)",
      calendarId: "A calendar you can change (default: primary)",
      emailGuests: "true to email guests (default: false)",
    },
  },
  {
    verb: "edit",
    description: "Change an event, or answer an invitation with response. For a repeating event, scope says whether the change reaches this occurrence, the whole series or this and every later one. A guest can only change their own response.",
    fields: {
      eventId: "From connections.search",
      calendarId: "The calendarId the search result shows (default: primary)",
      scope: "this (default for one occurrence), series (default for a series id), or following",
      response: "accepted, declined or tentative: your answer to the invitation. Cannot go with other changes",
      title: "optional",
      start: "A move: give start and end together, in the same form as create",
      end: "A move: give start and end together",
      timeZone: "optional",
      location: "optional",
      description: "optional",
      addAttendees: "Emails to add (optional)",
      removeAttendees: "Emails to remove (optional)",
      meet: "true to add a Google Meet link (optional)",
      emailGuests: "true to email guests about the change (default: false)",
    },
  },
  {
    verb: "delete",
    description: "Delete an event, an occurrence, a whole series or this and later occurrences. Deleting an event you were invited to declines it and removes it from your calendar.",
    fields: {
      eventId: "From connections.search",
      calendarId: "The calendarId the search result shows (default: primary)",
      scope: "this, series or following (see edit)",
      emailGuests: "true to email guests (default: false)",
    },
  },
];

/** Google Calendar as a connection adapter: live reads of the signed-in person's own calendars. Nothing is stored. */
export function createCalendarAdapter(client: SupabaseClient, deps: CalendarToolDeps = {}): ConnectionAdapter {
  const settings = deps.settings ?? googleOAuthSettings;
  const now = deps.now ?? (() => new Date());

  async function withCalendar(caller: ToolCaller, work: (api: CalendarApi) => Promise<ToolHandlerResult>): Promise<ToolHandlerResult> {
    const userId = caller.onBehalfOf;
    if (!userId) return refuse("calendar_requires_person", "Google Calendar needs a person's own login.");
    try {
      const access = await calendarAccessFor(client, caller.workspaceId, userId, { settings, fetchImpl: deps.fetch ?? fetch, now });
      if (!access.ok) return refuse(access.code, access.message);
      return await work(access.api);
    } catch (cause) {
      if (cause instanceof CalendarApiError) {
        if (cause.code === "not_found" || cause.code === "gone") return refuse("calendar_not_found", "This event or calendar does not exist, or you cannot open it.");
        if (cause.code === "forbidden") return refuse("calendar_forbidden", cause.googleMessage ?? "Google Calendar refused this request.");
        if (cause.code === "invalid_request") return refuse("invalid_input", cause.googleMessage ?? "Google Calendar did not accept this request.");
        if (cause.code === "rate_limited") return refuse("calendar_rate_limited", "Google Calendar is limiting requests right now. Try again in a minute.");
        if (cause.code === "unauthorized") return refuse("google_reconnect_required", "Reconnect Google");
      }
      await recordError({ client, workspaceId: caller.workspaceId, operation: "execution", code: "calendar_tool_failed", message: "A Google Calendar tool failed unexpectedly", error: cause });
      throw cause;
    }
  }

  const searchedCalendars = (all: CalendarListEntry[]) => all.filter((calendar) => calendar.selected === true || calendar.primary === true);
  const nameOf = (calendar: CalendarListEntry) => calendar.summaryOverride ?? calendar.summary ?? calendar.id;

  async function search(caller: ToolCaller, input: SearchInput): Promise<ToolHandlerResult> {
    if (input.fileId || input.content || input.includeHistory) return refuse("invalid_input", "Google Calendar search takes query, since, until, calendarId, limit and cursor.");
    const since = input.since === undefined ? now() : parseTime(input.since);
    const until = input.until === undefined ? null : parseTime(input.until);
    if (!since) return refuse("invalid_input", "since must be an ISO time with an offset or Z, or a date.");
    if (input.until !== undefined && !until) return refuse("invalid_input", "until must be an ISO time with an offset or Z, or a date.");
    if (until && until <= since) return refuse("invalid_input", "until must be after since.");
    const limit = input.limit ?? DEFAULT_LIMIT;
    const sig = createHash("sha256").update(JSON.stringify([since.toISOString(), until?.toISOString() ?? null, input.query ?? null, input.calendarId ?? null])).digest("hex").slice(0, 16);
    const cursor = input.cursor ? decodeCursor(input.cursor, sig) : null;
    if (input.cursor && !cursor) return invalidCursor();
    const seen = new Set(cursor?.seen ?? []);

    return withCalendar(caller, async (api) => {
      const calendars = input.calendarId
        ? [{ id: input.calendarId, name: undefined as string | undefined }]
        : searchedCalendars(await api.listCalendars()).map((calendar) => ({ id: calendar.id, name: nameOf(calendar) }));

      // Each calendar yields its first limit + 1 events past the cursor, enough to fill a page and know whether more follow.
      const perCalendar = await mapLimit(calendars, CALENDAR_CONCURRENCY, async (calendar) => {
        const found: Array<{ calendar: typeof calendar; event: CalendarEvent; at: number }> = [];
        let pageToken: string | undefined;
        do {
          const page = await api.listEvents({ calendarId: calendar.id, timeMin: since.toISOString(), timeMax: until?.toISOString(), q: input.query, pageToken });
          for (const event of page.events) {
            const at = startMs(event);
            if (event.status === "cancelled" || at === null) continue;
            if (cursor && (at < cursor.after || (at === cursor.after && seen.has(`${calendar.id}:${event.id}`)))) continue;
            found.push({ calendar, event, at });
          }
          pageToken = found.length > limit ? undefined : page.nextPageToken;
        } while (pageToken);
        return found;
      });

      const merged = perCalendar.flat().sort((a, b) => a.at - b.at || a.calendar.id.localeCompare(b.calendar.id) || a.event.id.localeCompare(b.event.id));
      const page = merged.slice(0, limit);
      let nextCursor: string | null = null;
      if (merged.length > limit) {
        const last = page[page.length - 1]!.at;
        const ids = page.filter((item) => item.at === last).map((item) => `${item.calendar.id}:${item.event.id}`);
        nextCursor = encodeCursor({ v: 1, sig, after: last, seen: cursor?.after === last ? [...seen, ...ids] : ids });
      }
      return { status: "ok", output: { provider: "google_calendar", results: page.map((item) => renderEventSummary(item.event, item.calendar)), nextCursor } };
    });
  }

  async function read(caller: ToolCaller, input: ReadInput): Promise<ToolHandlerResult> {
    if (!input.eventId) return refuse("invalid_input", "Google Calendar read needs eventId, from connections.search.");
    const eventId = input.eventId;
    const calendarId = input.calendarId ?? "primary";
    return withCalendar(caller, async (api) => {
      const event = await api.getEvent(calendarId, eventId);
      const calendars = await api.listCalendars();
      const calendar = calendars.find((entry) => entry.id === calendarId || (calendarId === "primary" && entry.primary));
      return { status: "ok", output: { provider: "google_calendar", event: renderEvent(event, { id: calendar?.id ?? calendarId, name: calendar ? nameOf(calendar) : undefined }) } };
    });
  }

  async function runCap(caller: ToolCaller, verb: WriteVerb): Promise<ToolHandlerResult | null> {
    const run = callerRun(caller);
    if (!run) return null;
    const tool = `connections.${verb}` as const;
    const max = (findToolPermission(run, tool, "google_calendar")?.limits as { maxPerRun?: number } | undefined)?.maxPerRun ?? DEFAULT_CAPS[verb];
    const count = deps.countCalls ?? ((runId: string, name: string, provider: string) => countRunToolCalls(client, runId, name, provider));
    return (await count(run.id, tool, "google_calendar")) >= max ? refuse("limit_reached", `This run has made ${max} calendar ${verb === "create" ? "events" : verb === "edit" ? "changes" : "deletions"}, its limit.`) : null;
  }

  /** Runs a write, then turns its result into the tool's answer. */
  async function write(caller: ToolCaller, verb: WriteVerb, emailGuests: boolean | undefined, work: (api: CalendarApi, policy: WritePolicy) => Promise<WriteResult>): Promise<ToolHandlerResult> {
    const unattended = callerRun(caller) !== null;
    if (unattended && emailGuests) return refuse("not_permitted", "A routine cannot email guests. Leave emailGuests out; guests still see the change on their calendars.");
    const capped = await runCap(caller, verb);
    if (capped) return capped;
    return withCalendar(caller, async (api) => {
      const result = await work(api, { unattended });
      return result.ok ? { status: "ok", output: result.output, summary: result.summary } : refuse(result.code, result.message);
    });
  }

  const eventFields = (input: CreateInput) => ({
    calendarId: input.calendarId, title: input.title, start: input.start!, end: input.end, timeZone: input.timeZone, allDay: input.allDay,
    attendees: input.attendees, location: input.location, description: input.description, meet: input.meet, recurrence: input.recurrence, emailGuests: input.emailGuests,
  });

  return {
    provider: "google_calendar",
    notConnectedMessage: "Google Calendar is not connected. A person can connect it with connections.connect.",
    actions: CALENDAR_ACTIONS,
    search: ({ caller }, input) => search(caller, input),
    read: ({ caller }, input) => read(caller, input),
    create: ({ caller }, input: CreateInput) => {
      if (input.type !== "event") return Promise.resolve(refuse("invalid_input", "Google Calendar create takes type event."));
      if (!input.start) return Promise.resolve(refuse("invalid_input", "Google Calendar create needs start."));
      if (input.folderId || input.content || input.values) return Promise.resolve(refuse("invalid_input", "folderId, content and values are for Google Drive files."));
      return write(caller, "create", input.emailGuests, (api) => createEvent(api, eventFields(input)));
    },
    edit: ({ caller }, input: EditInput) => {
      if (!input.eventId) return Promise.resolve(refuse("invalid_input", "Google Calendar edit needs eventId, from connections.search."));
      if (input.fileId || input.oldText || input.newText || input.appendText || input.range || input.values || input.expected || input.append || input.suggest) return Promise.resolve(refuse("invalid_input", "Those fields are for Google Drive files."));
      const { fileId: _fileId, oldText: _a, newText: _b, appendText: _c, range: _d, values: _e, expected: _f, append: _g, suggest: _h, ...fields } = input;
      return write(caller, "edit", input.emailGuests, (api, policy) => editEvent(api, { ...fields, eventId: input.eventId! }, now, policy));
    },
    delete: ({ caller }, input: DeleteInput) => write(caller, "delete", input.emailGuests, (api, policy) => deleteEvent(api, input, policy)),
    describe: async ({ caller }) => {
      if (!caller.onBehalfOf) return {};
      const result = await withCalendar(caller, async (api) => ({
        status: "ok",
        output: {
          calendars: (await api.listCalendars()).map((calendar) => ({
            id: calendar.id,
            name: nameOf(calendar),
            role: calendar.accessRole ?? null,
            timeZone: calendar.timeZone ?? null,
            primary: calendar.primary === true,
            selected: calendar.selected === true || calendar.primary === true,
            writable: calendar.accessRole === "owner" || calendar.accessRole === "writer",
          })),
        },
      }));
      return result.status === "ok" ? (result.output as Record<string, unknown>) : { calendarsError: result.status === "refused" ? result.message : "Could not list calendars." };
    },
    // Calendar text is the person's own. The audit row keeps ids, counts and flags, never a title, a description or an address.
    // A calendar write leaves no workspace event either, because the calendar is private to the person.
    event: () => null,
    audit: (verb, input) => ({
      provider: "google_calendar",
      ...(verb === "search" ? { query: input.query ? "[redacted]" : undefined, since: input.since, until: input.until, calendarId: input.calendarId, limit: input.limit, cursor: input.cursor ? "[redacted]" : undefined } : {}),
      ...(verb === "read" ? { calendarId: input.calendarId } : {}),
      ...(verb === "create" ? { calendarId: input.calendarId, allDay: input.allDay, guests: Array.isArray(input.attendees) ? input.attendees.length : 0, meet: input.meet, repeats: Array.isArray(input.recurrence) && input.recurrence.length > 0, emailGuests: input.emailGuests === true } : {}),
      ...(verb === "edit" ? {
        calendarId: input.calendarId, eventId: input.eventId, scope: input.scope, response: input.response, emailGuests: input.emailGuests === true,
        fields: ["title", "start", "end", "timeZone", "allDay", "location", "description", "meet"].filter((field) => input[field] !== undefined),
        added: Array.isArray(input.addAttendees) ? input.addAttendees.length : 0, removed: Array.isArray(input.removeAttendees) ? input.removeAttendees.length : 0,
      } : {}),
      ...(verb === "delete" ? { calendarId: input.calendarId, eventId: input.eventId, scope: input.scope, emailGuests: input.emailGuests === true } : {}),
    }),
  };
}
