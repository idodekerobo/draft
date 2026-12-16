import { afterEach, describe, expect, it, mock } from "bun:test";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PendingSessionView } from "./PendingSessionView";
import { sessionStartKey, usePendingStarts, withPendingSessions, type PendingStart, type StartVariables } from "./pending-starts";
import type { LiveSession } from "./types";

afterEach(cleanup);

const variables = (id: string): StartVariables => ({ id, startedAt: "2026-12-16T10:00:00Z", request: { text: "fix the login bug", harness: "claude", folderPath: "/work/marigold", model: null, effort: null } });

function run(client: QueryClient, id: string, mutationFn: () => Promise<unknown>) {
  const observer = new MutationObserver<unknown, Error, StartVariables>(client, { mutationKey: sessionStartKey("w1"), mutationFn, retry: false, gcTime: Infinity });
  const done = observer.mutate(variables(id)).catch(() => {});
  return { done, leave: observer.subscribe(() => {}) };
}

function mount(client: QueryClient) {
  let latest!: ReturnType<typeof usePendingStarts>;
  function Probe() { latest = usePendingStarts("w1"); return null; }
  const view = render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
  return { get: () => latest, view };
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

describe("usePendingStarts", () => {
  it("shows a start at once, keeps it after its view unmounts, and drops it when it succeeds", async () => {
    const client = new QueryClient();
    let finish!: (value: unknown) => void;
    const { leave } = run(client, "a", () => new Promise((resolve) => { finish = resolve; }));
    const first = mount(client);
    await settle();
    expect(first.get().pending).toMatchObject([{ id: "a", error: null }]);
    leave();
    first.view.unmount();
    const second = mount(client);
    expect(second.get().pending).toMatchObject([{ id: "a", error: null }]);
    await act(async () => { finish({ ok: true }); });
    await settle();
    expect(second.get().pending).toEqual([]);
  });

  it("keeps a start that failed before a session existed, until it is dismissed", async () => {
    const client = new QueryClient();
    run(client, "a", async () => ({ ok: false, error: "Choose a valid folder." }));
    const probe = mount(client);
    await settle();
    expect(probe.get().pending).toMatchObject([{ id: "a", error: "Choose a valid folder." }]);
    act(() => probe.get().dismiss("a"));
    await settle();
    expect(probe.get().pending).toEqual([]);
  });

  it("leaves a failure that made a session to the session view", async () => {
    const client = new QueryClient();
    run(client, "a", async () => ({ ok: false, error: "launch_failed", sessionId: "a" }));
    const probe = mount(client);
    await settle();
    expect(probe.get().pending).toEqual([]);
  });
});

describe("withPendingSessions", () => {
  const start: PendingStart = { ...variables("a"), id: "a", error: null };

  it("adds a starting row the server has not listed yet, so a refetch cannot drop it", () => {
    expect(withPendingSessions([], [start])).toMatchObject([{ id: "a", status: "starting", folder_name: "marigold" }]);
  });

  it("uses the server's row once there is one, without a duplicate", () => {
    const server = [{ id: "a", status: "live" } as LiveSession];
    expect(withPendingSessions(server, [start])).toBe(server);
  });
});

describe("PendingSessionView", () => {
  const start: PendingStart = { ...variables("a"), id: "a", error: null };

  it("shows the message and that the session is starting", () => {
    render(<PendingSessionView start={start} onRetry={() => {}} onEdit={() => {}} />);
    expect(screen.getAllByText("fix the login bug").length).toBeGreaterThan(0);
    expect(screen.getByText(/Starting…/)).toBeTruthy();
  });

  it("keeps the message on failure and offers retry and edit", () => {
    const onRetry = mock(() => {});
    const onEdit = mock(() => {});
    render(<PendingSessionView start={{ ...start, error: "Choose a valid folder." }} onRetry={onRetry} onEdit={onEdit} />);
    expect(screen.getByRole("alert").textContent).toContain("Choose a valid folder.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });
});
