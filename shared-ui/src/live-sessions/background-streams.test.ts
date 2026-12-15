import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createBackgroundStreams } from "./background-streams";
import type { LiveSessionsApi } from "./types";
import type { SessionStreamData } from "./useSessionStream";

const event = (seq: number) => ({ seq, source_id: String(seq), kind: "assistant_text", payload: { text: String(seq) }, created_at: "" });
const data = { session: { id: "s", revision: 0 }, viewer: { id: "u", name: "U" }, inputs: [], events: [event(1)], page: { agentId: null, events: [event(1)], dependencies: [], before: 1, after: 1, hasOlder: false, hasNewer: false, through: 1, readThrough: 1 } } as unknown as SessionStreamData;

describe("background streams", () => {
  it("updates a cached session without a mounted view and unsubscribes on close", async () => {
    const client = new QueryClient();
    const key = ["live-session", "s"];
    client.setQueryData(key, data);
    let signal: (event: string, payload?: unknown) => void = () => {};
    let stopped = false;
    const api = { fetchView: async () => { throw new Error("unexpected fetch"); }, watchSignals: (_topic: string, listener: typeof signal) => { signal = listener; return () => { stopped = true; }; } } as unknown as LiveSessionsApi;
    const streams = createBackgroundStreams(client, api);
    streams.ensure("s");
    signal("events", { v: 1, from_seq: 1, to_seq: 2, events: [event(2)] });
    await Promise.resolve();
    expect(client.getQueryData<SessionStreamData>(key)?.page?.readThrough).toBe(2);
    streams.close();
    expect(stopped).toBe(true);
  });
});
