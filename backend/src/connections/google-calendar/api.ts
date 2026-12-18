import { describeGoogleError, googleRequest, isGoogleRateLimit, type GoogleRequestOptions } from "../google/request";

const CALENDAR = "https://www.googleapis.com/calendar/v3";

export class CalendarApiError extends Error {
  constructor(
    message: string,
    readonly code: "unauthorized" | "forbidden" | "not_found" | "gone" | "conflict" | "rate_limited" | "invalid_request" | "request_failed",
    readonly status: number,
    readonly reason: string | null = null,
    /** Google's own words, safe to show a person. Never holds event text. */
    readonly googleMessage: string | null = null,
  ) {
    super(message);
    this.name = "CalendarApiError";
  }
}

export interface CalendarListEntry {
  id: string;
  summary?: string;
  summaryOverride?: string;
  timeZone?: string;
  accessRole?: "freeBusyReader" | "reader" | "writer" | "owner";
  primary?: boolean;
  selected?: boolean;
}

export interface CalendarEventTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface CalendarAttendee {
  email?: string;
  displayName?: string;
  responseStatus?: "needsAction" | "declined" | "tentative" | "accepted";
  organizer?: boolean;
  self?: boolean;
  optional?: boolean;
  resource?: boolean;
}

export interface CalendarEvent {
  id: string;
  status?: "confirmed" | "tentative" | "cancelled";
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  start?: CalendarEventTime;
  end?: CalendarEventTime;
  transparency?: "opaque" | "transparent";
  visibility?: string;
  organizer?: { email?: string; displayName?: string; self?: boolean };
  attendees?: CalendarAttendee[];
  attendeesOmitted?: boolean;
  recurrence?: string[];
  recurringEventId?: string;
  originalStartTime?: CalendarEventTime;
  iCalUID?: string;
  etag?: string;
  conferenceData?: { entryPoints?: Array<{ entryPointType?: string; uri?: string }> };
}

/** What a write sends. Fields Google sets itself, such as id and etag, are left out. */
export type CalendarEventBody = Partial<Omit<CalendarEvent, "id" | "etag" | "htmlLink" | "hangoutLink" | "iCalUID" | "conferenceData">> & {
  conferenceData?: { createRequest: { requestId: string; conferenceSolutionKey: { type: "hangoutsMeet" } } };
};

export interface ListEventsInput {
  calendarId: string;
  timeMin?: string;
  timeMax?: string;
  q?: string;
  pageToken?: string;
  maxResults?: number;
}

export interface WriteOptions {
  /** "all" emails guests. "none" sends no email, but guests' calendars still change. */
  sendUpdates: "all" | "none";
  /** Needed for Google to create a Meet link. Without it Google ignores the request without an error. */
  meet?: boolean;
}

export interface CalendarApi {
  listCalendars(): Promise<CalendarListEntry[]>;
  listInstances(calendarId: string, eventId: string, input?: { timeMin?: string; timeMax?: string }): Promise<CalendarEvent[]>;
  insertEvent(calendarId: string, body: CalendarEventBody, options: WriteOptions): Promise<CalendarEvent>;
  /** Replaces the event. A stale etag gives a "conflict" error, and the caller reads again. */
  updateEvent(calendarId: string, eventId: string, body: CalendarEventBody, etag: string | undefined, options: WriteOptions): Promise<CalendarEvent>;
  patchEvent(calendarId: string, eventId: string, body: CalendarEventBody, options: WriteOptions): Promise<CalendarEvent>;
  /** Deleting what is already gone is a success. */
  deleteEvent(calendarId: string, eventId: string, options: Pick<WriteOptions, "sendUpdates">): Promise<void>;
  listEvents(input: ListEventsInput): Promise<{ events: CalendarEvent[]; nextPageToken?: string }>;
  getEvent(calendarId: string, eventId: string): Promise<CalendarEvent>;
}

export function createCalendarApi(accessToken: string, fetchImpl: typeof fetch = fetch, requestOptions: GoogleRequestOptions = {}): CalendarApi {
  // A write retries only rate limits: a server error may mean it already took effect.
  const writeRetry: GoogleRequestOptions = { ...requestOptions, retryable: (info) => info.status === 429 || (info.status === 403 && /ratelimit/i.test(info.reason ?? "")) };

  async function call<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, params: Record<string, string | number | boolean | undefined> = {}, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const url = new URL(`${CALENDAR}${path}`);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value));
    const init: RequestInit = {
      method,
      headers: { authorization: `Bearer ${accessToken}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };
    const result = await googleRequest(() => fetchImpl(url, init), method === "GET" ? requestOptions : writeRetry);
    if (result.ok) return (result.response.status === 204 ? undefined : await result.response.json()) as T;
    const { info, attempts } = result;
    const message = describeGoogleError("Google Calendar", info, attempts);
    const fail = (code: CalendarApiError["code"]) => new CalendarApiError(message, code, info.status, info.reason, info.message);
    if (info.status === 401) throw fail("unauthorized");
    if (info.status === 404) throw fail("not_found");
    if (info.status === 410) throw fail("gone");
    if (info.status === 412) throw fail("conflict");
    if (isGoogleRateLimit(info)) throw fail("rate_limited");
    if (info.status === 403) throw fail("forbidden");
    if (info.status === 400) throw fail("invalid_request");
    throw fail("request_failed");
  }
  const get = <T>(path: string, params: Record<string, string | number | boolean | undefined> = {}) => call<T>("GET", path, params);
  const eventPath = (calendarId: string, eventId?: string) => `/calendars/${encodeURIComponent(calendarId)}/events${eventId ? `/${encodeURIComponent(eventId)}` : ""}`;
  const writeParams = (options: Partial<WriteOptions>) => ({ sendUpdates: options.sendUpdates, ...(options.meet ? { conferenceDataVersion: 1 } : {}) });

  return {
    async listCalendars() {
      const all: CalendarListEntry[] = [];
      let pageToken: string | undefined;
      do {
        const json = await get<{ items?: CalendarListEntry[]; nextPageToken?: string }>("/users/me/calendarList", { maxResults: 250, pageToken });
        all.push(...(json.items ?? []));
        pageToken = json.nextPageToken;
      } while (pageToken);
      return all;
    },

    // singleEvents turns a repeating series into its occurrences, so each one has its own start.
    async listEvents({ calendarId, timeMin, timeMax, q, pageToken, maxResults = 250 }) {
      const json = await get<{ items?: CalendarEvent[]; nextPageToken?: string }>(`/calendars/${encodeURIComponent(calendarId)}/events`, {
        singleEvents: true, orderBy: "startTime", timeMin, timeMax, q, pageToken, maxResults,
      });
      return { events: json.items ?? [], nextPageToken: json.nextPageToken };
    },

    getEvent(calendarId, eventId) {
      return get<CalendarEvent>(eventPath(calendarId, eventId));
    },

    async listInstances(calendarId, eventId, input = {}) {
      const all: CalendarEvent[] = [];
      let pageToken: string | undefined;
      do {
        const json = await get<{ items?: CalendarEvent[]; nextPageToken?: string }>(`${eventPath(calendarId, eventId)}/instances`, { timeMin: input.timeMin, timeMax: input.timeMax, maxResults: 250, pageToken });
        all.push(...(json.items ?? []));
        pageToken = json.nextPageToken;
      } while (pageToken);
      return all;
    },

    insertEvent(calendarId, body, options) {
      return call<CalendarEvent>("POST", eventPath(calendarId), writeParams(options), body);
    },

    updateEvent(calendarId, eventId, body, etag, options) {
      return call<CalendarEvent>("PUT", eventPath(calendarId, eventId), writeParams(options), body, etag ? { "if-match": etag } : {});
    },

    patchEvent(calendarId, eventId, body, options) {
      return call<CalendarEvent>("PATCH", eventPath(calendarId, eventId), writeParams(options), body);
    },

    async deleteEvent(calendarId, eventId, options) {
      try {
        await call<void>("DELETE", eventPath(calendarId, eventId), { sendUpdates: options.sendUpdates });
      } catch (cause) {
        if (cause instanceof CalendarApiError && cause.code === "gone") return;
        throw cause;
      }
    },
  };
}
