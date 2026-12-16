import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { StreamCoordinator } from "./stream-coordinator";
import type { SessionStreamData } from "./useSessionStream";
import type { LiveSessionEvent, LiveSessionsApi, SessionTranscriptPage } from "./types";

const event = (seq: number): LiveSessionEvent => ({ seq, source_id: String(seq), kind: "assistant_text", payload: { text: String(seq) }, created_at: "" });
const page = (after: number, through: number): SessionTranscriptPage => ({ agentId: null, events: Array.from({ length: through - after }, (_, index) => event(after + index + 1)), dependencies: [], before: after + 1, after: through, hasOlder: after > 0, hasNewer: false, through, readThrough: through });
function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = ["live-session", "s"];
  const data: SessionStreamData = { session: { id: "s" } as SessionStreamData["session"], viewer: { id: "u", name: "U" }, inputs: [], events: [event(1)], page: page(0, 1) };
  client.setQueryData(key, data);
  const reads: number[] = [];
  const api = { fetchView: async (_id: string, options: { after?: number; through?: number }) => {
    const after = options.after ?? 0;
    reads.push(after);
    return { page: page(after, Math.min(after + 200, options.through ?? after)) };
  } } as unknown as LiveSessionsApi;
  const coordinator = new StreamCoordinator(client, key);
  const detach = coordinator.attach(api, "s");
  return { client, key, coordinator, reads, detach };
}

describe("StreamCoordinator push", () => {
  it("fills a gap across multiple pages before applying later batches", async () => {
    const t = setup();
    await t.coordinator.onMessage({ kind: "events", from_seq: 401, to_seq: 402, events: [event(402)] });
    const result = t.client.getQueryData<SessionStreamData>(t.key)!;
    expect(t.reads).toEqual([1, 201, 401]);
    expect(result.page?.readThrough).toBe(402);
    expect(result.events).toHaveLength(402);
    t.detach();
  });
  it("ignores an old ping after the pushed batch arrived", async () => {
    const t = setup();
    await t.coordinator.onMessage({ kind: "events", from_seq: 1, to_seq: 2, events: [event(2)] });
    await t.coordinator.onMessage({ kind: "ping", seq: 2 });
    expect(t.reads).toEqual([]);
    expect(t.client.getQueryData<SessionStreamData>(t.key)?.page?.readThrough).toBe(2);
    t.detach();
  });
});

it("appends every page of a catch-up without replacing the cached transcript", async () => {
  const { streamQueryFn } = await import("./useSessionStream");
  const client = new QueryClient();
  const key = ["live-session", "s"];
  const existing: SessionStreamData = { session: { id: "s", last_seq: 1 } as SessionStreamData["session"], viewer: { id: "u", name: "U" }, inputs: [], events: [event(1)], page: page(0, 1) };
  client.setQueryData(key, existing);
  const requests: number[] = [];
  const api = { fetchView: async (_id: string, query: { after?: number; state?: boolean }) => {
    const after = query.after ?? 0;
    requests.push(after);
    const end = Math.min(after + 200, 405);
    return { page: { ...page(after, end), through: 405, hasNewer: end < 405 }, ...(query.state === false ? {} : { snapshot: { session: { id: "s", last_seq: 405 }, viewer: existing.viewer, inputs: [], approvals: [], agents: [] } }) };
  } } as unknown as LiveSessionsApi;
  const result = await streamQueryFn(api, "s", key)({ client });
  expect(requests).toEqual([1, 201, 401]);
  expect(result.events).toHaveLength(405);
  expect(result.events[0]?.seq).toBe(1);
  expect(result.page?.readThrough).toBe(405);
});

it("preserves the cached range and leaves a jump marker for a gap larger than five pages", async () => {
  const { streamQueryFn } = await import("./useSessionStream");
  const client = new QueryClient();
  const key = ["live-session", "s"];
  const existing: SessionStreamData = { session: { id: "s", last_seq: 1 } as SessionStreamData["session"], viewer: { id: "u", name: "U" }, inputs: [], events: [event(1)], page: page(0, 1) };
  client.setQueryData(key, existing);
  const calls: Array<number | undefined> = [];
  const api = { fetchView: async (_id: string, query: { after?: number; state?: boolean }) => {
    calls.push(query.after);
    const after = query.after ?? 1400;
    const end = Math.min(after + 200, 1600);
    return { page: { ...page(after, end), through: 1600, hasNewer: end < 1600 }, ...(query.state === false ? {} : { snapshot: { session: { id: "s", last_seq: 1600 }, viewer: existing.viewer, inputs: [], approvals: [], agents: [] } }) };
  } } as unknown as LiveSessionsApi;
  const result = await streamQueryFn(api, "s", key)({ client });
  expect(calls).toEqual([1, 201, 401, 601, 801, undefined]);
  expect(result.jump).toEqual({ from: 1001, to: 1400 });
  expect(result.events[0]?.seq).toBe(1);
  expect(result.events.at(-1)?.seq).toBe(1600);
  expect(result.events).toHaveLength(1201);
});

describe("a full read against pushed inputs", () => {
  const queued = { id: "i", author_user_id: "u", author_name: "U", text: "hello", state: "queued", reason: null, revision: 1, created_at: "", updated_at: "", mine: true } as SessionStreamData["inputs"][number];
  const existing = (): SessionStreamData => ({ session: { id: "s", last_seq: 1 } as SessionStreamData["session"], viewer: { id: "u", name: "U" }, inputs: [], events: [event(1)], page: page(0, 1) });
  const answer = { page: page(1, 1), snapshot: { session: { id: "s", last_seq: 1 }, viewer: { id: "u", name: "U" }, inputs: [], approvals: [], agents: [] } };

  it("drops a pushed input the server no longer has, even if the push that removed it was lost", async () => {
    const { streamQueryFn } = await import("./useSessionStream");
    const client = new QueryClient();
    const key = ["live-session", "s"];
    client.setQueryData(key, { ...existing(), inputs: [queued], inputRevisions: { i: 1 } });
    const api = { fetchView: async () => answer } as unknown as LiveSessionsApi;
    expect((await streamQueryFn(api, "s", key)({ client })).inputs).toEqual([]);
  });

  it("keeps an input that was pushed while the read was running", async () => {
    const { streamQueryFn } = await import("./useSessionStream");
    const client = new QueryClient();
    const key = ["live-session", "s"];
    client.setQueryData(key, existing());
    const api = { fetchView: async () => {
      client.setQueryData(key, { ...existing(), inputs: [queued], inputRevisions: { i: 1 } });
      return answer;
    } } as unknown as LiveSessionsApi;
    expect((await streamQueryFn(api, "s", key)({ client })).inputs.map((input) => input.id)).toEqual(["i"]);
  });
});
