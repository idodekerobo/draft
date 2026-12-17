import { describe, expect, it } from "bun:test";

process.env.SUPABASE_URL = process.env.SUPABASE_URL ?? "https://supabase.example.test";
process.env.SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY ?? "publishable-key";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY ?? "service-key";
process.env.INFERENCE_CREDENTIAL_KEK_V1 ??= Buffer.alloc(32, 7).toString("base64");
process.env.INFERENCE_CREDENTIAL_KEK_V2 ??= Buffer.alloc(32, 7).toString("base64");

const { parseUserId, parseWorkspaceId } = await import("draft-core/run-spec");
const { personCaller } = await import("draft-core/tools");
const { encryptCredentialPayload, CURRENT_CREDENTIAL_KEY_VERSION } = await import("../../../credentials/crypto");
const { createIntegrationTools } = await import("../../../metaharness/tools/definitions/integrations");
const { invokeTool } = await import("../../../metaharness/tools/invoke-tool");
const { ToolRegistry } = await import("../../../metaharness/tools/tool-registry");
const { CALENDAR_EVENTS_SCOPE } = await import("../../../connections/google/oauth");
const { fakeClient, fakeDb } = await import("../../routines/fake-client");
import type { ToolCaller } from "draft-core/tools";

const WS = "11111111-1111-4111-8111-111111111111";
const OWNER = "44444444-4444-4444-8444-444444444444";
const TEAMMATE = "55555555-5555-4555-8555-555555555555";
const settings = { clientId: "c", clientSecret: "s", redirectUri: "https://api.test/cb" };
const NOW = new Date("2026-12-18T12:00:00Z");

const person = (userId: string) => personCaller({ userId: parseUserId(userId), workspaceId: parseWorkspaceId(WS), via: "cli" });

const CALENDARS = [
  { id: "me@example.com", summary: "Me", primary: true, selected: true, accessRole: "owner", timeZone: "America/New_York" },
  { id: "team@example.com", summary: "Team", selected: true, accessRole: "reader", timeZone: "UTC" },
  { id: "holidays@example.com", summary: "Holidays", accessRole: "reader" },
];

const at = (iso: string) => ({ dateTime: iso });
const EVENTS: Record<string, unknown[]> = {
  "me@example.com": [
    { id: "a", summary: "Standup", start: at("2026-12-18T14:00:00Z"), end: at("2026-12-18T14:15:00Z"), attendees: [{ email: "me@example.com", self: true, responseStatus: "accepted" }, { email: "ada@example.com", responseStatus: "needsAction" }], organizer: { email: "ada@example.com" }, hangoutLink: "https://meet.google.com/abc" },
    { id: "c", summary: "Gym", start: at("2026-12-18T16:00:00Z"), end: at("2026-12-18T17:00:00Z"), transparency: "transparent", organizer: { self: true } },
    { id: "gone", status: "cancelled", start: at("2026-12-18T15:00:00Z"), end: at("2026-12-18T15:30:00Z") },
  ],
  "team@example.com": [
    { id: "b", summary: "Offsite", start: { date: "2026-12-18" }, end: { date: "2026-12-19" } },
    { id: "d", summary: "Same time", start: at("2026-12-18T14:00:00Z"), end: at("2026-12-18T14:30:00Z") },
  ],
  "holidays@example.com": [{ id: "h", summary: "Holiday", start: { date: "2026-12-25" }, end: { date: "2026-12-26" } }],
};

function calendarFetch(options: { urls?: string[]; token?: { status: number; body: unknown } } = {}) {
  const token = options.token ?? { status: 200, body: { access_token: "access", expires_in: 3600 } };
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    options.urls?.push(url.toString());
    if (url.host === "oauth2.googleapis.com") return Response.json(token.body, { status: token.status });
    if (url.pathname.endsWith("/calendarList")) return Response.json({ items: CALENDARS });
    const events = url.pathname.match(/\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    if (!events) return Response.json({ error: { code: 404 } }, { status: 404 });
    const requested = decodeURIComponent(events[1]!);
    const calendar = requested === "primary" ? "me@example.com" : requested;
    const list = EVENTS[calendar];
    if (!list) return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
    if (events[2]) {
      const one = list.find((event) => (event as { id: string }).id === events[2]);
      return one ? Response.json(one) : Response.json({ error: { code: 404 } }, { status: 404 });
    }
    return Response.json({ items: list });
  }) as unknown as typeof fetch;
}

function setup(fetchFn = calendarFetch(), scopes: string[] | null = [CALENDAR_EVENTS_SCOPE]) {
  const db = fakeDb({
    connections: [{ id: "conn-1", workspace_id: WS, provider: "google_calendar", connected_by_user_id: OWNER, credential_id: "cred-1", status: "active", last_error_at: null, config_json: scopes ? { scopes } : {} }],
    credentials: [{
      id: "cred-1", workspace_id: WS, provider: "google", status: "active", expires_at: null,
      encrypted_payload: encryptCredentialPayload(JSON.stringify({ refresh_token: "refresh-1", scopes: [] }), CURRENT_CREDENTIAL_KEY_VERSION),
      encryption_key_version: CURRENT_CREDENTIAL_KEY_VERSION,
    }],
  });
  const registry = new ToolRegistry(createIntegrationTools(fakeClient(db), { calendar: { fetch: fetchFn, settings: () => settings, now: () => NOW } }));
  const audits: Array<{ arguments: unknown }> = [];
  const invoke = (caller: ToolCaller, tool: string, input: unknown) =>
    invokeTool({ registry, audit: async (entry) => { audits.push(entry as never); }, authorizeUser: async () => null }, caller, tool, input);
  return { db, invoke, audits };
}

type Page = { status: string; output: { results: Array<{ id: string; calendarId: string }>; nextCursor: string | null } };
const ids = (page: unknown) => (page as Page).output.results.map((result) => result.id);

describe("Google Calendar search", () => {
  it("merges the selected calendars by start, skips cancelled events and unselected calendars", async () => {
    const urls: string[] = [];
    const { invoke } = setup(calendarFetch({ urls }));
    const page = await invoke(person(OWNER), "connections.search", { provider: "google_calendar", since: "2026-12-18T00:00:00Z", until: "2026-12-19T00:00:00Z" });
    expect(ids(page)).toEqual(["b", "a", "d", "c"]);
    const results = (page as { output: { results: Array<Record<string, unknown>> } }).output.results;
    expect(page).toMatchObject({ output: { provider: "google_calendar", nextCursor: null } });
    expect(results[0]).toMatchObject({ id: "b", calendarId: "team@example.com", allDay: true, title: "Offsite" });
    expect(results[1]).toMatchObject({ id: "a", calendarId: "me@example.com", hasMeet: true, myResponse: "accepted", snippet: "1 guest · you: accepted" });
    expect((page as { output: { results: Array<{ busy: boolean }> } }).output.results.map((result) => result.busy)).toEqual([true, true, true, false]);
    expect(urls.some((url) => url.includes("holidays%40example.com"))).toBe(false);
    const listUrl = new URL(urls.find((url) => url.includes("/events"))!);
    expect(listUrl.searchParams.get("timeMin")).toBe("2026-12-18T00:00:00.000Z");
    expect(listUrl.searchParams.get("timeMax")).toBe("2026-12-19T00:00:00.000Z");
    expect(listUrl.searchParams.get("singleEvents")).toBe("true");
  });

  it("starts at now by default, and takes one calendar by id", async () => {
    const urls: string[] = [];
    const { invoke } = setup(calendarFetch({ urls }));
    const page = await invoke(person(OWNER), "connections.search", { provider: "google_calendar", calendarId: "holidays@example.com", query: "holiday" });
    expect(ids(page)).toEqual(["h"]);
    const listUrl = new URL(urls.find((url) => url.includes("/events"))!);
    expect(listUrl.searchParams.get("timeMin")).toBe(NOW.toISOString());
    expect(listUrl.searchParams.get("q")).toBe("holiday");
    expect(urls.some((url) => url.endsWith("/calendarList"))).toBe(false);
  });

  it("pages with a cursor, keeping events that start at the same moment apart", async () => {
    const { invoke } = setup();
    const args = { provider: "google_calendar", since: "2026-12-18T00:00:00Z", limit: 2 };
    const first = await invoke(person(OWNER), "connections.search", args) as Page;
    expect(ids(first)).toEqual(["b", "a"]);
    const second = await invoke(person(OWNER), "connections.search", { ...args, cursor: first.output.nextCursor }) as Page;
    expect(ids(second)).toEqual(["d", "c"]);
    expect(second.output.nextCursor).toBeNull();
  });

  it("refuses a cursor from another search, and bad times", async () => {
    const { invoke } = setup();
    const first = await invoke(person(OWNER), "connections.search", { provider: "google_calendar", since: "2026-12-18T00:00:00Z", limit: 1 }) as Page;
    expect(await invoke(person(OWNER), "connections.search", { provider: "google_calendar", since: "2026-12-17T00:00:00Z", limit: 1, cursor: first.output.nextCursor })).toMatchObject({ status: "refused", code: "invalid_cursor" });
    expect(await invoke(person(OWNER), "connections.search", { provider: "google_calendar", since: "tomorrow" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(await invoke(person(OWNER), "connections.search", { provider: "google_calendar", since: "2026-12-19", until: "2026-12-18" })).toMatchObject({ status: "refused", code: "invalid_input" });
    expect(await invoke(person(OWNER), "connections.search", { provider: "google_calendar", since: "2026-12-18T10:00:00" })).toMatchObject({ status: "refused", code: "invalid_input" });
  });

  it("redacts the words searched for in the audit row", async () => {
    const { invoke, audits } = setup();
    await invoke(person(OWNER), "connections.search", { provider: "google_calendar", query: "therapy" });
    expect(JSON.stringify(audits)).not.toContain("therapy");
    expect(audits[0]?.arguments).toMatchObject({ provider: "google_calendar", query: "[redacted]" });
  });
});

describe("Google Calendar read", () => {
  it("reads one event with guests, your answer, the Meet link and the calendar's name", async () => {
    const { invoke } = setup();
    const result = await invoke(person(OWNER), "connections.read", { provider: "google_calendar", eventId: "a", calendarId: "me@example.com" });
    expect(result).toMatchObject({ status: "ok", output: { provider: "google_calendar", event: {
      id: "a", title: "Standup", calendarName: "Me", isOrganizer: false, myResponse: "accepted", meetLink: "https://meet.google.com/abc",
      attendees: [{ email: "me@example.com", you: true, response: "accepted" }, { email: "ada@example.com", response: "needsAction" }],
    } } });
  });

  it("reads the primary calendar by default, and says an event or calendar is missing", async () => {
    const { invoke } = setup();
    expect(await invoke(person(OWNER), "connections.read", { provider: "google_calendar", eventId: "c" })).toMatchObject({ status: "ok", output: { event: { id: "c", busy: false, isOrganizer: true, myResponse: null } } });
    expect(await invoke(person(OWNER), "connections.read", { provider: "google_calendar", eventId: "nope" })).toMatchObject({ status: "refused", code: "calendar_not_found" });
    expect(await invoke(person(OWNER), "connections.read", { provider: "google_calendar", eventId: "a", calendarId: "other@example.com" })).toMatchObject({ status: "refused", code: "calendar_not_found" });
    expect(await invoke(person(OWNER), "connections.read", { provider: "google_calendar" })).toMatchObject({ status: "refused", code: "invalid_input" });
  });

  it("cuts a long description and says so", async () => {
    EVENTS["me@example.com"]!.push({ id: "long", summary: "Long", description: "x".repeat(5000), start: at("2026-12-20T10:00:00Z"), end: at("2026-12-20T11:00:00Z") });
    const { invoke } = setup();
    const result = await invoke(person(OWNER), "connections.read", { provider: "google_calendar", eventId: "long" }) as { output: { event: { description: string; descriptionTruncated: boolean } } };
    expect(result.output.event.description).toHaveLength(4000);
    expect(result.output.event.descriptionTruncated).toBe(true);
  });
});

describe("Google Calendar access", () => {
  it("refuses a person without their own connection, even when a teammate is connected", async () => {
    const { invoke } = setup();
    expect(await invoke(person(TEAMMATE), "connections.search", { provider: "google_calendar" })).toMatchObject({ status: "refused", code: "calendar_not_connected" });
  });

  it("asks to reconnect when the Calendar scope is missing, and degrades the connection on invalid_grant", async () => {
    const missing = setup(calendarFetch(), ["https://www.googleapis.com/auth/gmail.readonly"]);
    expect(await missing.invoke(person(OWNER), "connections.search", { provider: "google_calendar" })).toMatchObject({ status: "refused", code: "google_reconnect_required" });
    const revoked = setup(calendarFetch({ token: { status: 400, body: { error: "invalid_grant" } } }));
    expect(await revoked.invoke(person(OWNER), "connections.search", { provider: "google_calendar" })).toMatchObject({ status: "refused", code: "google_reconnect_required" });
    expect(revoked.db.tables.connections![0]!.status).toBe("degraded");
  });

  it("lists the person's calendars in connections.list, with the verbs they may use", async () => {
    const { invoke } = setup();
    const result = await invoke(person(OWNER), "connections.list", { provider: "google_calendar" }) as { output: { connections: Array<Record<string, unknown>> } };
    const row = result.output.connections[0]!;
    expect(row).toMatchObject({ provider: "google_calendar", status: "connected", destination: "only_you" });
    expect((row.actions as Array<{ verb: string }>).map((action) => action.verb)).toEqual(["search", "read"]);
    expect(row.calendars).toEqual([
      { id: "me@example.com", name: "Me", role: "owner", timeZone: "America/New_York", primary: true, selected: true, writable: true },
      { id: "team@example.com", name: "Team", role: "reader", timeZone: "UTC", primary: false, selected: true, writable: false },
      { id: "holidays@example.com", name: "Holidays", role: "reader", timeZone: null, primary: false, selected: false, writable: false },
    ]);
  });

  it("shows a teammate no Calendar verbs while they have no connection of their own", async () => {
    const { invoke } = setup();
    const result = await invoke(person(TEAMMATE), "connections.list", { provider: "google_calendar" }) as { output: { connections: Array<Record<string, unknown>> } };
    expect(result.output.connections[0]).toMatchObject({ provider: "google_calendar", status: "not_connected", actions: [] });
  });
});
