import { afterEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useSessionInputs } from "./useSessionInputs";
import { useWakingSession } from "./useWakingSession";
import { displayStatus } from "./display-status";
import { sessionStreamKey, type SessionStreamData } from "./useSessionStream";
import { liveSessionsQueryKey } from "./sessions-list";
import type { LiveSession, LiveSessionInput, LiveSessionsApi } from "./types";

afterEach(cleanup);

test("zero-event cloud sessions show Waking immediately, survive stale list refresh and reconcile the claim", async () => {
  const client = new QueryClient();
  const session = { id: "s1", status: "sleeping", execution_target: "sandbox", last_seq: 0, started_at: new Date().toISOString(), last_event_at: null } as LiveSession;
  client.setQueryData(sessionStreamKey("s1"), { session, inputs: [] });
  client.setQueryData(liveSessionsQueryKey("w1"), { sessions: [session] });
  let finish!: (input: LiveSessionInput) => void;
  const api = { sendMessage: () => new Promise<LiveSessionInput>((resolve) => { finish = resolve; }) } as unknown as LiveSessionsApi;
  let send!: (text: string) => Promise<void>;
  function Probe() {
    const { data } = useQuery<SessionStreamData>({ queryKey: sessionStreamKey("s1"), enabled: false });
    send = useSessionInputs(api, "s1", data?.inputs ?? [], async () => {}).send;
    const { data: list } = useQuery<{ sessions: LiveSession[] }>({ queryKey: liveSessionsQueryKey("w1"), enabled: false });
    const row = useWakingSession(list!.sessions[0]);
    return <span>{displayStatus(row, Date.now()).label}</span>;
  }
  render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
  expect(screen.getByText("Sleeping")).toBeTruthy();
  let pending!: Promise<void>;
  act(() => { pending = send("wake up"); });
  await screen.findByText("Waking up");
  act(() => { client.setQueryData(liveSessionsQueryKey("w1"), { sessions: [session] }); });
  expect(screen.getByText("Waking up")).toBeTruthy();
  await act(async () => { finish({ id: "input", text: "wake up", state: "queued", mine: true, wake: "claimed" } as LiveSessionInput); await pending; });
  await waitFor(() => expect(screen.getByText("Waking up")).toBeTruthy());
  act(() => { client.setQueryData(liveSessionsQueryKey("w1"), { sessions: [{ ...session, status: "live", last_event_at: new Date().toISOString() }] }); });
  await screen.findByText("Live");
});

test("the optimistic wake clock starts at the send and does not reset when the row re-renders", async () => {
  const client = new QueryClient();
  const longAgo = "2026-12-01T00:00:00.000Z";
  const session = { id: "s1", status: "sleeping", execution_target: "sandbox", last_seq: 4, started_at: longAgo, last_event_at: longAgo } as LiveSession;
  client.setQueryData(sessionStreamKey("s1"), { session, inputs: [] });
  let finish!: (input: LiveSessionInput) => void;
  const api = { sendMessage: () => new Promise<LiveSessionInput>((resolve) => { finish = resolve; }) } as unknown as LiveSessionsApi;
  let send!: (text: string) => Promise<void>;
  function Probe({ tick }: { tick: number }) {
    const { data } = useQuery<SessionStreamData>({ queryKey: sessionStreamKey("s1"), enabled: false });
    send = useSessionInputs(api, "s1", data?.inputs ?? [], async () => {}).send;
    const row = useWakingSession(data!.session);
    return <span data-testid="attempt" data-tick={tick}>{row.attempt_started_at ?? "none"}</span>;
  }
  const view = render(<QueryClientProvider client={client}><Probe tick={0} /></QueryClientProvider>);
  expect(screen.getByTestId("attempt").textContent).toBe("none");
  let pending!: Promise<void>;
  act(() => { pending = send("wake up"); });
  await waitFor(() => expect(screen.getByTestId("attempt").textContent).not.toBe("none"));
  const first = screen.getByTestId("attempt").textContent!;
  expect(Date.parse(first)).toBeGreaterThan(Date.now() - 5000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  view.rerender(<QueryClientProvider client={client}><Probe tick={1} /></QueryClientProvider>);
  expect(screen.getByTestId("attempt").textContent).toBe(first);
  await act(async () => { finish({ id: "input", text: "wake up", state: "queued", mine: true, wake: "claimed" } as LiveSessionInput); await pending; });
});
