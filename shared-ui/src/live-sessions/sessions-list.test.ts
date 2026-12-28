import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { isUnread } from "draft-core/live-sessions";
import { applySessionActivity, keepNewerActivity, mergeForwardFields, liveSessionsQueryKey, markSeenInLists, patchSessionFields, sessionTitle, syncSessionIntoLists } from "./sessions-list";
import type { LiveSession } from "./types";

describe("sessionTitle", () => {
  it("drops the author tag of a Draft message", () => {
    expect(sessionTitle({ title: "[idode@example.com via Draft] hello", folder_name: "app" })).toBe("hello");
  });

  it("falls back to the folder when there is no title", () => {
    expect(sessionTitle({ title: null, folder_name: "app" })).toBe("New session in app");
    expect(sessionTitle({ title: "[A via Draft] ", folder_name: null })).toBe("New session in a folder");
  });
});

const row = (id: string, last_event_at: string | null): LiveSession => ({
  id, owner_user_id: "u1", owner_name: "Maya", title: "t", folder_name: "f", host_name: null, status: "live",
  started_at: "2026-10-27T00:00:00Z", ended_at: null, last_event_at, last_seq: 0,
});

describe("syncSessionIntoLists", () => {
  const key = liveSessionsQueryKey("w1");
  const setup = () => {
    const client = new QueryClient();
    client.setQueryData(key, { sessions: [row("a", "2026-10-27T10:00:00Z")] });
    return client;
  };
  const activity = (client: QueryClient) => client.getQueryData<{ sessions: LiveSession[] }>(key)!.sessions[0]!.last_event_at;

  it("takes a newer row", () => {
    const client = setup();
    syncSessionIntoLists(client, row("a", "2026-10-27T11:00:00Z"));
    expect(activity(client)).toBe("2026-10-27T11:00:00Z");
  });

  it("does not let an older server row undo a newer guess", () => {
    const client = setup();
    syncSessionIntoLists(client, row("a", "2026-10-27T11:00:00Z"));
    syncSessionIntoLists(client, row("a", "2026-10-27T10:00:00Z"));
    expect(activity(client)).toBe("2026-10-27T11:00:00Z");
  });

  it("goes back to the old time when forced", () => {
    const client = setup();
    syncSessionIntoLists(client, row("a", "2026-10-27T11:00:00Z"));
    syncSessionIntoLists(client, row("a", "2026-10-27T10:00:00Z"), true);
    expect(activity(client)).toBe("2026-10-27T10:00:00Z");
  });
});

describe("keepNewerActivity", () => {
  it("keeps a newer cached time over an older server time, and takes the server time once it passes", () => {
    const previous = { sessions: [row("a", "2026-10-27T11:00:00Z")] };
    expect(keepNewerActivity(previous, { sessions: [row("a", "2026-10-27T10:00:00Z")] }).sessions[0]!.last_event_at).toBe("2026-10-27T11:00:00Z");
    expect(keepNewerActivity(previous, { sessions: [row("a", "2026-10-27T12:00:00Z")] }).sessions[0]!.last_event_at).toBe("2026-10-27T12:00:00Z");
  });
});

describe("unread state in the list cache", () => {
  const key = liveSessionsQueryKey("w1");
  const seeded = (extra: Partial<LiveSession>) => {
    const client = new QueryClient();
    client.setQueryData(key, { sessions: [{ ...row("a", "2026-10-27T10:00:00Z"), mine: true, last_seq: 5, last_turn_settled_seq: 4, seen_through_seq: 4, ...extra }] });
    return client;
  };
  const first = (client: QueryClient) => client.getQueryData<{ sessions: LiveSession[] }>(key)!.sessions[0]!;

  it("patches a row from a signal payload at once", () => {
    const client = seeded({});
    expect(applySessionActivity(client, { session_id: "a", last_seq: 9, last_turn_settled_seq: 9, last_event_at: "2026-10-27T11:00:00Z" })).toBe(true);
    expect(first(client)).toMatchObject({ last_seq: 9, last_turn_settled_seq: 9, last_event_at: "2026-10-27T11:00:00Z" });
    expect(isUnread(first(client))).toBe(true);
  });

  it("refuses a signal without a payload, so the list refetches instead", () => {
    expect(applySessionActivity(seeded({}), {})).toBe(false);
    expect(applySessionActivity(seeded({}), undefined)).toBe(false);
  });

  it("keeps the higher seq when signals arrive out of order", () => {
    const client = seeded({});
    applySessionActivity(client, { session_id: "a", last_seq: 9, last_turn_settled_seq: 9, last_event_at: "2026-10-27T11:00:00Z" });
    applySessionActivity(client, { session_id: "a", last_seq: 7, last_turn_settled_seq: 6, last_event_at: "2026-10-27T10:30:00Z" });
    expect(first(client)).toMatchObject({ last_seq: 9, last_turn_settled_seq: 9, last_event_at: "2026-10-27T11:00:00Z" });
  });

  it("clears the dot at once when marked seen, and a refetch already in flight does not bring it back", () => {
    const client = seeded({ last_turn_settled_seq: 9 });
    const stale = { sessions: [first(client)] };
    markSeenInLists(client, "a", 9);
    expect(isUnread(first(client))).toBe(false);
    const fresh = keepNewerActivity(client.getQueryData(key), stale);
    expect(isUnread(fresh.sessions[0]!)).toBe(false);
  });

  it("does not let a view snapshot, which has no seen-through, clear the viewer's cursor", () => {
    const client = seeded({});
    syncSessionIntoLists(client, { ...row("a", "2026-10-27T12:00:00Z"), last_seq: 6, last_turn_settled_seq: 5 });
    expect(first(client)).toMatchObject({ seen_through_seq: 4, last_turn_settled_seq: 5 });
  });
});

describe("isUnread", () => {
  it("counts a finished turn past the cursor, for own sessions and for opened ones only", () => {
    expect(isUnread({ mine: true, last_turn_settled_seq: 3, seen_through_seq: null })).toBe(true);
    expect(isUnread({ mine: true, last_turn_settled_seq: 0, seen_through_seq: null })).toBe(false);
    expect(isUnread({ mine: false, last_turn_settled_seq: 3, seen_through_seq: null })).toBe(false);
    expect(isUnread({ mine: false, last_turn_settled_seq: 3, seen_through_seq: 0 })).toBe(true);
    expect(isUnread({ mine: false, last_turn_settled_seq: 3, seen_through_seq: 3 })).toBe(false);
    expect(isUnread({ mine: false, last_turn_settled_seq: 3, seen_through_seq: null, marked_unread: true })).toBe(true);
  });
});

describe("cached transcripts on a signal", () => {
  const streamKey = (id: string) => ["live-session", id] as const;
  const signal = { session_id: "a", last_seq: 9, last_turn_settled_seq: 9, last_event_at: "2026-10-27T11:00:00Z" };
  const withStream = (inputs: { state: string }[]) => {
    const client = new QueryClient();
    let fetches = 0;
    client.setQueryData(liveSessionsQueryKey("w1"), { sessions: [row("a", "2026-10-27T10:00:00Z")] });
    client.getQueryCache().build(client, { queryKey: streamKey("a"), queryFn: async () => { fetches++; return { inputs: [] }; } });
    client.setQueryData(streamKey("a"), { inputs });
    return { client, fetches: () => fetches };
  };

  it("only marks a cached transcript stale", async () => {
    const t = withStream([]);
    applySessionActivity(t.client, signal, streamKey);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.fetches()).toBe(0);
    expect(t.client.getQueryState(streamKey("a"))!.isInvalidated).toBe(true);
  });

  it("refreshes a cached transcript at once while a sent message still shows as waiting", async () => {
    const t = withStream([{ state: "queued" }]);
    applySessionActivity(t.client, signal, streamKey);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.fetches()).toBe(1);
  });
});

describe("sidebar freshness", () => {
  const key = liveSessionsQueryKey("w1");
  const first = (client: QueryClient) => client.getQueryData<{ sessions: LiveSession[] }>(key)!.sessions[0]!;

  it("a full snapshot read before a newer write does not undo its title, even when activity ties", () => {
    const client = new QueryClient();
    client.setQueryData(key, { sessions: [row("a", "2026-10-27T10:00:00Z")] });
    syncSessionIntoLists(client, { ...row("a", "2026-10-27T10:00:00Z"), title: "new" }, false, 200);
    syncSessionIntoLists(client, { ...row("a", "2026-10-27T10:00:00Z"), title: "old", last_seq: 5 }, false, 100);
    expect(first(client).title).toBe("new");
    expect(first(client).last_seq).toBe(5);
  });

  it("a field patch moves forward fields always and changeable fields only from a newer read", () => {
    const client = new QueryClient();
    client.setQueryData(key, { sessions: [row("a", "2026-10-27T10:00:00Z")] });
    patchSessionFields(client, "a", { status: "sleeping" }, 200);
    patchSessionFields(client, "a", { status: "live", last_seq: 9, last_event_at: "2026-10-27T11:00:00Z" }, 100);
    expect(first(client)).toMatchObject({ status: "sleeping", last_seq: 9, last_event_at: "2026-10-27T11:00:00Z" });
    patchSessionFields(client, "a", { status: "starting" });
    expect(first(client).status).toBe("starting");
  });
});

describe("mergeForwardFields attempt_started_at", () => {
  it("keeps the newer attempt time, so an older read never undoes a newer wake", () => {
    expect(mergeForwardFields({ attempt_started_at: "2026-12-18T10:00:05Z" }, { attempt_started_at: "2026-12-10T08:00:00Z" }).attempt_started_at).toBe("2026-12-18T10:00:05Z");
    expect(mergeForwardFields({ attempt_started_at: "2026-12-10T08:00:00Z" }, { attempt_started_at: "2026-12-18T10:00:05Z" }).attempt_started_at).toBe("2026-12-18T10:00:05Z");
  });

  it("takes the incoming time when the row had none, and leaves it unset when neither has one", () => {
    expect(mergeForwardFields({}, { attempt_started_at: "2026-12-18T10:00:05Z" }).attempt_started_at).toBe("2026-12-18T10:00:05Z");
    expect("attempt_started_at" in mergeForwardFields({}, {})).toBe(false);
  });
});
