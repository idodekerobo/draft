# Google Calendar

Connect Google on the Connections page or run `draft connections connect --provider google`.
One sign-in connects Gmail, Google Calendar and Google Drive. Your calendar is private to you.
Draft stores no calendar data: your agent reads your events live, with your own Google login,
only when you ask. Teammates and their agents cannot see your calendar. A routine cannot use it
yet.

Google asks for two permissions: change events on your calendars, and list which calendars you
have. Draft never asks for your Google settings or for other people's free/busy times.

## What your agent can do now

- **List your calendars:** `draft connections list --provider google-calendar`, or
  `connections.list` with `provider: "google_calendar"`. Each calendar shows its id, name, your
  role, its time zone, and whether searches include it. Writable calendars are marked.
- **List or search events:** `draft connections search --provider google-calendar`, or
  `connections.search`.
- **Read one event:** `draft connections read --provider google-calendar --event-id <id>`, or
  `connections.read`.

Creating, changing, RSVPing to and deleting events comes next.

## Search

```bash
draft connections search --provider google-calendar --since 2026-12-18T00:00:00-05:00 --until 2026-12-19T00:00:00-05:00
draft connections search --provider google-calendar --query 'dentist' --since 2026-12-01 --until 2027-01-01
draft connections search --provider google-calendar --calendar-id team@example.com
```

- **The window:** `since` and `until` take an ISO time with an offset or `Z`, or a date alone,
  which means that day in UTC. Without `since`, the window starts now. Without `until`, it has
  no end. To see "tomorrow" in your own time zone, give the offset.
- **What matches:** every event that overlaps the window. An event that ends exactly when the
  window starts is not included, and neither is one that starts exactly when it ends.
- **`query`:** optional. It matches the title, description, location or a guest's email, whole
  words only.
- **Which calendars:** your primary calendar and every calendar you have selected in Google
  Calendar. `calendarId` limits a search to one calendar, selected or not.
- **Order and pages:** events come in start order, merged across calendars. A repeating event
  shows as its separate occurrences. `limit` is 1 to 50 (default 20). Pass `nextCursor` back as
  `cursor` with the same `query`, `since`, `until` and `calendarId` for the next page.
- **A result** has `id`, `calendarId`, `calendarName`, `title`, `start`, `end`, `allDay`, `busy`,
  `myResponse`, `isRecurring`, `hasMeet` and a short `snippet`.

## Read

`eventId` comes from a search. Pass the `calendarId` the result shows; without it, Draft uses
your primary calendar. An id of one occurrence of a repeating event works too.

The event has its title, start and end, time zone, location, description (cut at 4,000
characters, with `descriptionTruncated`), organizer, `isOrganizer`, guests with their answers,
`myResponse`, `meetLink`, `link`, `recurrence` and `recurringEventId`. For an all-day event,
`end` is the day after the last day. `busy: false` means Google shows you as free during it.

## Errors

| Error | Meaning |
| --- | --- |
| `calendar_not_connected` | Connect Google first. |
| `google_reconnect_required` | Google ended access, or the sign-in lacks Calendar. Reconnect Google. |
| `calendar_not_found` | The event or calendar does not exist, or you cannot open it. |
| `calendar_forbidden` | Google refused the request. The message is Google's own. |
| `calendar_rate_limited` | Google is limiting requests. Try again in a minute. |
| `invalid_input` | A time was not ISO with an offset, `until` was not after `since`, or a field was missing. |
| `invalid_cursor` | The cursor is from a different search. Start again. |

An administrator must enable the Google Calendar API in the Google Cloud project and add both
Calendar scopes to the consent screen before testing.
