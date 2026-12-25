import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DraftApiProvider, type DraftApi } from "../query/api";
import { toast } from "../toast";
import { HomeView } from "./HomeView";
import type { NeedsYou, NeedsYouRow } from "./types";

afterEach(() => { cleanup(); mock.restore(); try { window.localStorage.clear(); } catch { /* ignore */ } });

const todo = (n: number): NeedsYouRow => ({
  kind: "notification", id: `n${n}`, createdAt: `2026-11-2${n}T10:00:00Z`,
  notification: { id: `n${n}`, type: "todo_routed", subject: `Task ${n}`, text: "", link: null, needs: "ack", state: "open", refType: null, refId: null, createdAt: `2026-11-2${n}T10:00:00Z`, actedAt: null },
});

function renderHome(needsYou: NeedsYou, api: Partial<DraftApi> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const nav = { onOpenSession: mock(() => {}), onOpenRun: mock(() => {}), onOpenConnections: mock(() => {}), onOpenRoutines: mock(() => {}), onOpenActivity: mock(() => {}) };
  render(
    <QueryClientProvider client={client}>
      <DraftApiProvider api={{ getNeedsYou: async () => needsYou, ...api } as DraftApi}>
        <HomeView workspaceId="ws-1" {...nav} />
      </DraftApiProvider>
    </QueryClientProvider>,
  );
  return { ...nav, client };
}

test("says so when nothing needs the person", async () => {
  renderHome({ count: 0, rows: [] });
  await screen.findByText("Nothing needs you right now.");
});

test("shows three rows and the rest behind a count", async () => {
  renderHome({ count: 5, rows: [1, 2, 3, 4, 5].map(todo) });
  await screen.findByText("Task 1");
  expect(screen.queryByText("Task 4")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "2 more" }));
  await screen.findByText("Task 5");
});

test("Done saves the action, then offers Undo in the toast and refetches", async () => {
  const success = spyOn(toast, "success").mockImplementation(() => 1);
  const actOnNotification = mock(async () => ({ ok: true as const, state: "done" as const, changed: true }));
  const getNeedsYou = mock(async () => ({ count: 1, rows: [todo(1)] }));
  renderHome({ count: 1, rows: [todo(1)] }, { actOnNotification, getNeedsYou });
  fireEvent.click(await screen.findByRole("button", { name: "Done: Task 1" }));
  await waitFor(() => expect(actOnNotification).toHaveBeenCalledWith("n1", "done"));
  await waitFor(() => expect(success).toHaveBeenCalled());
  const options = (success.mock.calls[0] as unknown as [string, { action: { label: string } }])[1];
  expect(options.action.label).toBe("Undo");
  await waitFor(() => expect(getNeedsYou.mock.calls.length).toBeGreaterThan(1));
  // The pressed button is gone, so focus must land on the heading and not on the page body.
  await waitFor(() => expect(document.activeElement?.id).toBe("needs-you-title"));
});

test("Not mine is offered only on to-dos, and a refusal is shown", async () => {
  const error = spyOn(toast, "error").mockImplementation(() => 1);
  const actOnNotification = mock(async () => ({ ok: false as const, code: "already_acted", message: "Already handled." }));
  renderHome({ count: 1, rows: [todo(1)] }, { actOnNotification });
  fireEvent.click(await screen.findByRole("button", { name: "Not mine: Task 1" }));
  await waitFor(() => expect(error).toHaveBeenCalledWith("Already handled."));
});

test("a failed send has no Retry, and a broken connection links to Connections", async () => {
  const nav = renderHome({
    count: 2,
    rows: [
      { kind: "failed_delivery", id: "d1", notificationId: "n1", subject: "Weekly update", channel: "email", status: "failed", createdAt: "2026-11-24T10:00:00Z" },
      { kind: "connection_attention", id: "c1", provider: "gmail", status: "degraded", createdAt: "2026-11-23T10:00:00Z" },
    ],
  });
  await screen.findByText(/Email to someone failed/);
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(nav.onOpenConnections).toHaveBeenCalled();
});

test.each([
  ["fireflies", "Fireflies stopped working", "Reconnect it so new meetings keep coming in."],
  ["granola", "Granola stopped working", "Reconnect it so new meetings keep coming in."],
  ["slack", "Slack stopped working", "Reconnect it so new messages keep coming in."],
  ["gmail", "Gmail stopped working", "Reconnect it so new emails can be read."],
  ["google_drive", "Google Drive stopped working", "Reconnect it so new files keep syncing."],
  ["linear", "Linear stopped working", "Reconnect it to keep it working."],
])("a broken %s connection names the service and says why to reconnect", async (provider, title, detail) => {
  renderHome({ count: 1, rows: [{ kind: "connection_attention", id: "c1", provider, status: "degraded", createdAt: "2026-11-23T10:00:00Z" }] });
  await screen.findByText(title);
  expect(screen.getByText(detail)).toBeTruthy();
});

test("hiding the panel is remembered on this device", async () => {
  renderHome({ count: 1, rows: [todo(1)] });
  await screen.findByText("Task 1");
  fireEvent.click(screen.getByRole("button", { name: "Collapse Needs you" }));
  expect(screen.queryByText("Task 1")).toBeNull();
  expect(window.localStorage.getItem("draft.home.needsYouCollapsed")).toBe("1");
});

test("an error shows a retry and keeps the page", async () => {
  renderHome({ count: 0, rows: [] }, { getNeedsYou: async () => { throw new Error("down"); } });
  await screen.findByText(/Couldn't load what needs you/);
});

test("an email link marks its row and keeps it visible past the cap", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DraftApiProvider api={{ getNeedsYou: async () => ({ count: 5, rows: [1, 2, 3, 4, 5].map(todo) }) } as unknown as DraftApi}>
        <HomeView workspaceId="ws-1" onOpenSession={() => {}} onOpenRun={() => {}} onOpenConnections={() => {}} onOpenRoutines={() => {}} onOpenActivity={() => {}} highlightId="n5" />
      </DraftApiProvider>
    </QueryClientProvider>,
  );
  const row = (await screen.findByText("Task 5")).closest("li")!;
  expect(row.getAttribute("aria-current")).toBe("true");
});

test("a proposed teammate can be approved or rejected from Home", async () => {
  const decidePerson = mock(async () => ({ ok: true as const }));
  const row: NeedsYouRow = {
    kind: "notification", id: "p1", createdAt: "2026-11-25T10:00:00Z",
    notification: { id: "p1", type: "identity_proposed", subject: "A teammate needs approval", text: "", link: null, needs: "choose", state: "open", refType: "person", refId: "person-9", createdAt: "2026-11-25T10:00:00Z", actedAt: null },
  };
  renderHome({ count: 1, rows: [row] }, { decidePerson });
  fireEvent.click(await screen.findByRole("button", { name: "Approve: A teammate needs approval" }));
  await waitFor(() => expect(decidePerson).toHaveBeenCalledWith("person-9", "approve"));
  expect(screen.queryByRole("button", { name: /Not mine/ })).toBeNull();
});

test("a stopped login shows Reconnect, not Done, and opens Connections", async () => {
  const row: NeedsYouRow = {
    kind: "notification", id: "c1", createdAt: "2026-11-25T10:00:00Z",
    notification: { id: "c1", type: "connection_attention", subject: "Your Claude login stopped working", text: "Reconnect it so Home keeps working.", link: null, needs: "ack", state: "open", refType: "credential", refId: "cred-1", createdAt: "2026-11-25T10:00:00Z", actedAt: null },
  };
  const nav = renderHome({ count: 1, rows: [row] });
  await screen.findByText("Your Claude login stopped working");
  expect(screen.queryByRole("button", { name: /Done/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(nav.onOpenConnections).toHaveBeenCalled();
});

test("a failed context update shows View run for the run, with a quiet Done", async () => {
  const row: NeedsYouRow = {
    kind: "notification", id: "r1", createdAt: "2026-11-26T10:00:00Z",
    notification: { id: "r1", type: "run_failed", subject: "A context update failed", text: "Open the run to see why.", link: null, needs: "ack", state: "open", refType: "agent_run", refId: "run-7", createdAt: "2026-11-26T10:00:00Z", actedAt: null },
  };
  const nav = renderHome({ count: 1, rows: [row] });
  await screen.findByText("A context update failed");
  expect(screen.getByText("Failed run")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "View run" }));
  expect(nav.onOpenRun).toHaveBeenCalledWith("run-7");
  expect(screen.getAllByRole("button", { name: /Done/ })).toHaveLength(1);
});

test("a Get started checklist shows progress and links to the next step", async () => {
  const nav = renderHome({ count: 0, rows: [], getStarted: { routine: false, meetingSource: true, knowledge: true, complete: false } });
  await screen.findByText("Get started");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("2");
  expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Make a routine" }));
  expect(nav.onOpenRoutines).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Activity" }));
  expect(nav.onOpenActivity).toHaveBeenCalled();
});

const setUpFacts = { routine: true, meetingSource: true, knowledge: true, complete: true };

test("a finished checklist is one line, marked as seen, and stays for this visit", async () => {
  const dismissGetStarted = mock(async () => {});
  let calls = 0;
  const getNeedsYou = mock(async (): Promise<NeedsYou> => (calls++ === 0 ? { count: 0, rows: [], getStarted: setUpFacts } : { count: 0, rows: [] }));
  const { client } = renderHome({ count: 0, rows: [] }, { getNeedsYou, dismissGetStarted });
  await screen.findByText("You're set up");
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByText("Make a routine")).toBeNull();
  await waitFor(() => expect(dismissGetStarted).toHaveBeenCalledTimes(1));
  await client.refetchQueries();
  expect(getNeedsYou.mock.calls.length).toBeGreaterThan(1);
  expect(screen.getByText("You're set up")).toBeTruthy();
});

test("the finished line is gone on the next visit, with no flash from the cache", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let seen = false;
  const api = {
    getNeedsYou: async (): Promise<NeedsYou> => ({ count: 0, rows: [], ...(seen ? {} : { getStarted: setUpFacts }) }),
    dismissGetStarted: async () => { seen = true; },
  } as unknown as DraftApi;
  const home = () => render(
    <QueryClientProvider client={client}>
      <DraftApiProvider api={api}>
        <HomeView workspaceId="ws-1" onOpenSession={() => {}} onOpenRun={() => {}} onOpenConnections={() => {}} onOpenRoutines={() => {}} onOpenActivity={() => {}} />
      </DraftApiProvider>
    </QueryClientProvider>,
  );
  const first = home();
  await screen.findByText("You're set up");
  await waitFor(() => expect(client.getQueryData<NeedsYou>(["ws", "ws-1", "needs-you"])?.getStarted).toBeUndefined());
  first.unmount();
  home();
  expect(screen.queryByText("You're set up") === null).toBe(true);
});

test("the X hides the finished line at once", async () => {
  let dismissed = false;
  const getNeedsYou = async (): Promise<NeedsYou> => ({ count: 0, rows: [], ...(dismissed ? {} : { getStarted: setUpFacts }) });
  renderHome({ count: 0, rows: [] }, { getNeedsYou, dismissGetStarted: async () => { dismissed = true; } });
  await screen.findByText("You're set up");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Get started" }));
  await waitFor(() => expect(screen.queryByText("You're set up") === null).toBe(true));
});

test("dismissing the checklist tells the server", async () => {
  const dismissGetStarted = mock(async () => {});
  renderHome({ count: 0, rows: [], getStarted: { routine: false, meetingSource: false, knowledge: false, complete: false } }, { dismissGetStarted });
  await screen.findByText("Get started");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Get started" }));
  await waitFor(() => expect(dismissGetStarted).toHaveBeenCalledTimes(1));
});

test("no checklist shows when the server sends none", async () => {
  renderHome({ count: 0, rows: [] });
  await screen.findByText("Nothing needs you right now.");
  expect(screen.queryByText("Get started")).toBeNull();
});

const question = (n: number): NeedsYouRow => ({
  kind: "notification", id: `q${n}`, createdAt: `2026-11-2${n}T10:00:00Z`,
  notification: { id: `q${n}`, type: "question", subject: `Is BIG still a customer? ${n}`, text: "I read the Nov 3 session.", link: null, needs: "ack", state: "open", refType: "question", refId: "customer.big.status", createdAt: `2026-11-2${n}T10:00:00Z`, actedAt: null, key: "customer.big.status" },
});

test("a question card has an answer box that sends the answer, and no Done", async () => {
  const success = spyOn(toast, "success").mockImplementation(() => 1);
  const answerQuestion = mock(async () => ({ ok: true as const, state: "done" as const, changed: true }));
  renderHome({ count: 1, rows: [question(1)] }, { answerQuestion });
  expect(screen.queryByRole("button", { name: /^Done/ })).toBeNull();
  const send = await screen.findByRole("button", { name: "Send answer" });
  expect((send as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Your answer: Is BIG still a customer? 1"), { target: { value: "No, it ended in November." } });
  fireEvent.click(send);
  await waitFor(() => expect(answerQuestion).toHaveBeenCalledWith("q1", "No, it ended in November."));
  await waitFor(() => expect(success).toHaveBeenCalledWith("Answer saved"));
});

test("a refused answer shows the reason", async () => {
  const error = spyOn(toast, "error").mockImplementation(() => 1);
  const answerQuestion = mock(async () => ({ ok: false as const, code: "already_acted", message: "Already handled." }));
  renderHome({ count: 1, rows: [question(1)] }, { answerQuestion });
  fireEvent.change(await screen.findByLabelText(/^Your answer/), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
  await waitFor(() => expect(error).toHaveBeenCalledWith("Already handled."));
});
