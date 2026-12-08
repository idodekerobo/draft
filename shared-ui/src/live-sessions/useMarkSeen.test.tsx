import { afterEach, expect, it } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { liveSessionsQueryKey } from "./sessions-list";
import { useMarkSeen, type MarkSeenState } from "./useMarkSeen";
import type { LiveSession, LiveSessionsApi } from "./types";
afterEach(cleanup);

const row: LiveSession = { id: "s", owner_user_id: "u", owner_name: "U", title: "t", folder_name: null, host_name: null, status: "live",
  started_at: "", ended_at: null, last_event_at: null, last_seq: 9, last_turn_settled_seq: 9, seen_through_seq: 4, mine: true };

function setup(initial: MarkSeenState, fail = false) {
  const calls: number[] = [];
  const api = { markSeen: async (_id: string, seq: number) => { calls.push(seq); if (fail) throw new Error("offline"); } } as unknown as LiveSessionsApi;
  const client = new QueryClient();
  client.setQueryData(liveSessionsQueryKey("w"), { sessions: [row] });
  function Probe({ state }: { state: MarkSeenState }) { useMarkSeen(api, "s", state); return null; }
  const view = render(<QueryClientProvider client={client}><Probe state={initial} /></QueryClientProvider>);
  const rerender = (state: MarkSeenState) => view.rerender(<QueryClientProvider client={client}><Probe state={state} /></QueryClientProvider>);
  const seen = () => client.getQueryData<{ sessions: LiveSession[] }>(liveSessionsQueryKey("w"))!.sessions[0]!.seen_through_seq;
  return { calls, rerender, seen };
}
const base: MarkSeenState = { eligible: true, target: 9, committedThrough: 9, atLatest: true };

it("marks the latest finished turn seen when it is on screen, and clears the dot at once", async () => {
  const t = setup(base);
  await waitFor(() => expect(t.calls).toEqual([9]));
  expect(t.seen()).toBe(9);
});

it("only records a first open while the reader is scrolled up, then marks seen when they reach the bottom", async () => {
  const t = setup({ ...base, atLatest: false });
  await waitFor(() => expect(t.calls).toEqual([0]));
  await new Promise((r) => setTimeout(r, 600));
  expect(t.calls).toEqual([0]);
  t.rerender(base);
  await waitFor(() => expect(t.calls).toEqual([0, 9]));
});

it("waits until the turn's events are committed before marking it seen", async () => {
  const t = setup({ ...base, committedThrough: 5 });
  await new Promise((r) => setTimeout(r, 600));
  expect(t.calls).toEqual([0]);
  t.rerender(base);
  await waitFor(() => expect(t.calls).toEqual([0, 9]));
});

it("does nothing for Home or a routine result", async () => {
  const t = setup({ ...base, eligible: false });
  await new Promise((r) => setTimeout(r, 600));
  expect(t.calls).toEqual([]);
});

it("tries again on the next look after a failed write", async () => {
  const t = setup(base, true);
  await waitFor(() => expect(t.calls).toEqual([9]));
  t.rerender({ ...base, atLatest: false });
  t.rerender(base);
  await waitFor(() => expect(t.calls.filter((s) => s === 9).length).toBe(2));
});
