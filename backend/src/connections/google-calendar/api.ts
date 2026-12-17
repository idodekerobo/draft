import { describeGoogleError, googleRequest, isGoogleRateLimit, type GoogleRequestOptions } from "../google/request";

const CALENDAR = "https://www.googleapis.com/calendar/v3";

export class CalendarApiError extends Error {
  constructor(
    message: string,
    readonly code: "unauthorized" | "forbidden" | "not_found" | "gone" | "rate_limited" | "invalid_request" | "request_failed",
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

export interface ListEventsInput {
  calendarId: string;
  timeMin?: string;
  timeMax?: string;
  q?: string;
  pageToken?: string;
  maxResults?: number;
}

export interface CalendarApi {
  listCalendars(): Promise<CalendarListEntry[]>;
  listEvents(input: ListEventsInput): Promise<{ events: CalendarEvent[]; nextPageToken?: string }>;
  getEvent(calendarId: string, eventId: string): Promise<CalendarEvent>;
}

export function createCalendarApi(accessToken: string, fetchImpl: typeof fetch = fetch, requestOptions: GoogleRequestOptions = {}): CalendarApi {
  async function get<T>(path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
    const url = new URL(`${CALENDAR}${path}`);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value));
    const result = await googleRequest(() => fetchImpl(url, { headers: { authorization: `Bearer ${accessToken}` } }), requestOptions);
    if (result.ok) return (await result.response.json()) as T;
    const { info, attempts } = result;
    const message = describeGoogleError("Google Calendar", info, attempts);
    const fail = (code: CalendarApiError["code"]) => new CalendarApiError(message, code, info.status, info.reason, info.message);
    if (info.status === 401) throw fail("unauthorized");
    if (info.status === 404) throw fail("not_found");
    if (info.status === 410) throw fail("gone");
    if (isGoogleRateLimit(info)) throw fail("rate_limited");
    if (info.status === 403) throw fail("forbidden");
    if (info.status === 400) throw fail("invalid_request");
    throw fail("request_failed");
  }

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
      return get<CalendarEvent>(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
    },
  };
}
