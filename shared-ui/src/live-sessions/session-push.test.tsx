import { afterEach, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { useSessionStream } from "./useSessionStream";
import type { LiveSession, LiveSessionsApi } from "./types";

afterEach(cleanup);

it("renders a pushed event without another view request", async () => {
  let signal: (event: string, payload?: unknown) => void = () => {};
  let requests = 0;
  const session = { id: "s", last_seq: 1, status: "live" } as LiveSession;
  const event = (seq: number) => ({ seq, source_id: String(seq), kind: "assistant_text", payload: { text: String(seq) }, created_at: "" });
  const api = {
    fetchView: async () => {
      requests++;
      return { page: { agentId: null, events: [event(1)], dependencies: [], before: 1, after: 1, hasOlder: false, hasNewer: false, through: 1, readThrough: 1 }, snapshot: { session, viewer: { id: "u", name: "User" }, inputs: [], approvals: [], agents: [] } };
    },
    watchSignals: (_topic: string, listener: typeof signal) => { signal = listener; return () => {}; },
  } as unknown as LiveSessionsApi;
  function Probe() { return <span>{useSessionStream(api, "s").events.map((row) => row.seq).join(",")}</span>; }
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Suspense fallback="loading"><Probe /></Suspense></QueryClientProvider>);
  await screen.findByText("1");
  await act(async () => { signal("events", { v: 1, from_seq: 1, to_seq: 2, events: [event(2)] }); });
  await waitFor(() => expect(screen.getByText("1,2")).toBeTruthy());
  expect(requests).toBe(1);
});
