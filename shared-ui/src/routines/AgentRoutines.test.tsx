import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Suspense, type ReactNode } from "react";
import { DraftApiProvider, type DraftApi } from "../query/api";
import { toast } from "../toast";
import { RoutineError, toRoutineError } from "./errors";
import { RoutinesPanel } from "./RoutinesPanel";
import type { CreateRoutineInput, Routine, RoutineAgentStatus, RoutineRun, RoutineRunOutcome, RoutinesResponse } from "./types";

afterEach(() => { cleanup(); sessionStorage.clear(); });

function agentRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: "digest",
    taskType: "agent_routine",
    title: "Weekly digest",
    routineDescription: "Runs an agent on this schedule.",
    scheduleDescription: "Daily at 9:00 AM",
    preset: "daily",
    time: "09:00",
    weekday: null,
    timezone: "UTC",
    cron: null,
    intervalSeconds: null,
    enabled: true,
    editable: "full",
    connectionLabel: null,
    needsReconnect: false,
    nextRunAt: "2099-01-01T09:00:00.000Z",
    lastCheckedAt: null,
    lastRun: null,
    updatedByName: null,
    kind: "recurring",
    runAt: null,
    firedAt: null,
    madeByAgent: false,
    createdByRunId: null,
    createdBySessionId: null,
    visibility: "shared",
    agent: {
      prompt: "Summarize the week.",
      harness: "claude",
      model: "haiku",
      createdByName: "Maya",
      lastRun: { id: "run-2", status: "failed", startedAt: "2026-10-27T09:00:00.000Z", endedAt: "2026-10-27T09:01:00.000Z" },
    },
    ...overrides,
  };
}

const runs: RoutineRun[] = [
  { id: "run-2", status: "failed", startedAt: "2026-10-27T09:00:00.000Z", endedAt: "2026-10-27T09:01:00.000Z" },
  { id: "run-1", status: "completed", startedAt: "2026-10-26T09:00:00.000Z", endedAt: "2026-10-26T09:03:00.000Z" },
];

function setup(options: { connectedProviders?: RoutinesResponse["connectedProviders"]; gmailConnected?: boolean; driveConnected?: boolean; calendarConnected?: boolean; onReconnect?: () => void; canEdit?: boolean; routines?: Routine[]; createRoutine?: DraftApi["createRoutine"]; updateRoutine?: DraftApi["updateRoutine"]; deleteRoutine?: DraftApi["deleteRoutine"]; agents?: RoutinesResponse["agents"]; renderAgentSetup?: (harness: string, status: RoutineAgentStatus, refresh: () => void) => ReactNode; initialOpenId?: string; track?: import("../analytics/events").TrackFn; runRoutine?: (id: string) => Promise<RoutineRunOutcome> } = {}) {
  const response: RoutinesResponse = { routines: options.routines ?? [agentRoutine()], canEdit: options.canEdit ?? true, agents: options.agents, connectedProviders: options.connectedProviders, gmailConnected: options.gmailConnected, driveConnected: options.driveConnected, calendarConnected: options.calendarConnected };
  const getRoutineRuns = mock(async () => runs);
  const createRoutine = mock(options.createRoutine ?? (async (input: CreateRoutineInput) => agentRoutine({ id: "new", title: input.title, agent: { prompt: input.prompt, harness: "claude", model: input.model, createdByName: "Maya", lastRun: null } })));
  const updateRoutine = mock(options.updateRoutine ?? (async () => response.routines[0]!));
  const deleteRoutine = mock(options.deleteRoutine ?? (async () => {}));
  const runRoutine = mock(options.runRoutine ?? (async (_id: string): Promise<RoutineRunOutcome> => ({ status: "started", runId: "run-1", sessionId: "s-1" })));
  const getRoutineSlackChannels = mock(async () => [{ id: "C1", name: "general" }, { id: "C2", name: "eng" }]);
  const getRoutineGithubRepos = mock(async () => ["acme/app", "acme/site"]);
  const onOpenRun = mock((_id: string, _routine: { id: string; title: string }) => {});
  const api: DraftApi = { getRuns: async () => ({ runs: [], nextCursor: null }), getNeedsYou: async () => ({ count: 0, rows: [] }), actOnNotification: async () => ({ ok: true, state: "done", changed: true }), decidePerson: async () => ({ ok: true }), getRoutines: async () => ({ ...response }), updateRoutine, createRoutine, deleteRoutine, getRoutineRuns, runRoutine, getRoutineSlackChannels, getRoutineGithubRepos };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DraftApiProvider api={api} track={options.track}>
        <Suspense fallback="loading">
          <RoutinesPanel workspaceId="ws-1" onReconnect={options.onReconnect} onOpenRun={onOpenRun} renderAgentSetup={options.renderAgentSetup} initialOpenId={options.initialOpenId} />
        </Suspense>
      </DraftApiProvider>
    </QueryClientProvider>,
  );
  return { createRoutine, updateRoutine, deleteRoutine, getRoutineRuns, runRoutine, onOpenRun, response };
}

const ready = () => screen.findByRole("button", { name: /^All/ });

describe("agent routines in the list", () => {
  it("shows the agent, model and creator under the name and the newest run's outcome", async () => {
    setup();
    await ready();
    expect(screen.getByText("Claude Code · Haiku · by Maya")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
  });

  it("says a routine has not run yet", async () => {
    setup({ routines: [agentRoutine({ agent: { ...agentRoutine().agent!, lastRun: null } })] });
    await ready();
    expect(screen.getByText("No runs yet")).toBeTruthy();
  });
});

describe("run history", () => {
  it("lists the runs in the details and opens one", async () => {
    const { onOpenRun } = setup();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Weekly digest" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("What should it do?") as HTMLTextAreaElement).value).toBe("Summarize the week.");
    const rows = await within(dialog).findAllByRole("button", { name: /Completed|Failed/ });
    expect(rows).toHaveLength(2);

    fireEvent.click(rows[1]!);
    expect(onOpenRun).toHaveBeenCalledWith("run-1", expect.objectContaining({ id: "digest", title: "Weekly digest" }));
  });

  it("opens the routine's details at first when it is told where a person came back from", async () => {
    setup({ initialOpenId: "digest" });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Weekly digest" })).toBeTruthy();
  });

  it("is already loaded when the dialog opens, so no loading state flashes", async () => {
    const { getRoutineRuns } = setup();
    await ready();
    const link = screen.getByRole("button", { name: "Weekly digest" });
    fireEvent.pointerEnter(link);
    await waitFor(() => expect(getRoutineRuns).toHaveBeenCalledTimes(1));

    fireEvent.click(link);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("status", { name: "Loading runs" })).toBeNull();
    expect(within(dialog).getAllByRole("button", { name: /Completed|Failed/ })).toHaveLength(2);
    expect(getRoutineRuns).toHaveBeenCalledTimes(1);
  });
});

describe("creating a routine", () => {
  it("reports setup once when New routine opens", async () => {
    const track = mock((_event: string, _props: unknown) => {});
    setup({ track: track as never });
    fireEvent.click(await screen.findByRole("button", { name: "New routine" }));
    await screen.findByRole("dialog");
    expect(track.mock.calls).toEqual([["routine_setup_started", {}]]);
  });

  it("sends the request with the chosen schedule and adds the routine to the list", async () => {
    const { createRoutine } = setup({ routines: [] });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");

    const create = within(dialog).getByRole("button", { name: "Create routine" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "  Launch watch " } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "List launch risks." } });
    fireEvent.change(within(dialog).getByLabelText("Time"), { target: { value: "08:30" } });
    expect(create.disabled).toBe(false);

    await act(async () => fireEvent.click(create));
    await waitFor(() => expect(createRoutine).toHaveBeenCalledTimes(1));
    expect(createRoutine.mock.calls[0]![0]).toMatchObject({ title: "Launch watch", prompt: "List launch risks.", harness: "claude", model: null, when: { schedule: { preset: "daily", time: "08:30" } } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Launch watch" })).toBeTruthy();
  });

  it("sends no steps when the routine is not split", async () => {
    const { createRoutine } = setup({ routines: [] });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Plain" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Do one thing." } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));
    await waitFor(() => expect(createRoutine).toHaveBeenCalledTimes(1));
    expect("steps" in (createRoutine.mock.calls[0]![0] as object)).toBe(false);
  });

  it("splits into steps while creating, renames the request to a goal, and sends the steps with the routine", async () => {
    const { createRoutine } = setup({ routines: [] });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    const create = within(dialog).getByRole("button", { name: "Create routine" }) as HTMLButtonElement;

    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Decision digest" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Write the weekly decision digest." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Split into steps" }));

    expect(within(dialog).getAllByLabelText(/Instructions for step/)).toHaveLength(2);
    expect((within(dialog).getByLabelText(/What is this routine for\?/) as HTMLTextAreaElement).value).toBe("Write the weekly decision digest.");
    expect((within(dialog).getByLabelText(/Instructions for step 1/) as HTMLTextAreaElement).value).toBe("Write the weekly decision digest.");
    expect(create.disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText(/Instructions for step 2/), { target: { value: "Turn the decisions into a short digest." } });
    expect(create.disabled).toBe(false);

    await act(async () => fireEvent.click(create));
    await waitFor(() => expect(createRoutine).toHaveBeenCalledTimes(1));
    const sent = createRoutine.mock.calls[0]![0] as CreateRoutineInput;
    expect(sent).toMatchObject({ title: "Decision digest", prompt: "Write the weekly decision digest." });
    expect(sent.steps).toEqual([
      { key: "step_1", prompt: "Write the weekly decision digest.", model: null, fanOut: { over: "none" }, output: { type: "text" } },
      { key: "step_2", prompt: "Turn the decisions into a short digest.", model: null, fanOut: { over: "none" }, output: { type: "text" }, inputsFrom: ["step_1"] },
    ]);
  });

  it("defaults Drive on for a connected owner and saves an explicit opt out", async () => {
    const { createRoutine } = setup({ routines: [], driveConnected: true });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit access" }));
    const drive = within(dialog).getByLabelText("Edit Drive files") as HTMLInputElement;
    expect(drive.checked).toBe(true);
    fireEvent.click(drive);
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Read only" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Review the plan." } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));
    await waitFor(() => expect(createRoutine).toHaveBeenCalledTimes(1));
    expect(createRoutine.mock.calls[0]![0]).toMatchObject({ canEditDrive: false });
  });

  it("turns Read my Gmail and Use my calendar on by default when connected, and sends the choice", async () => {
    const { createRoutine } = setup({ routines: [], gmailConnected: true, calendarConnected: true });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit access" }));
    const gmail = within(dialog).getByLabelText("Read my Gmail") as HTMLInputElement;
    const calendar = within(dialog).getByLabelText("Use my calendar") as HTMLInputElement;
    expect(gmail.checked).toBe(true);
    expect(calendar.checked).toBe(true);
    fireEvent.click(gmail);
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Inbox watch" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Flag urgent mail." } });

    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));
    await waitFor(() => expect(createRoutine).toHaveBeenCalledTimes(1));
    expect(createRoutine.mock.calls[0]![0]).toMatchObject({ canReadGmail: false, canUseCalendar: true });
  });

  it("shows Gmail as not connected with a Connect action when the viewer has no Gmail", async () => {
    const onReconnect = mock(() => {});
    setup({ routines: [], gmailConnected: false, onReconnect });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Gmail not connected")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit access" }));
    expect(within(dialog).queryByLabelText("Read my Gmail")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect Gmail" }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("shows a teammate's routine with the owner's Gmail, never the viewer's, and no Connect action", async () => {
    const base = agentRoutine();
    const routine = { ...base, agent: { ...base.agent!, canReadGmail: false, ownerGmailConnected: false, ownedByViewer: false } };
    setup({ routines: [routine], gmailConnected: true, initialOpenId: "digest" });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit access" }));
    expect(within(dialog).queryByLabelText("Read my Gmail")).toBeNull();
    expect(within(dialog).getByText("Not connected. Only Maya can connect their Gmail.")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Connect Gmail" })).toBeNull();
  });

  it("names the owner when a teammate views a routine that reads their Gmail", async () => {
    const base = agentRoutine();
    const routine = { ...base, agent: { ...base.agent!, canReadGmail: true, ownerGmailConnected: true, ownedByViewer: false } };
    setup({ routines: [routine], gmailConnected: false, initialOpenId: "digest" });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit access" }));
    expect((within(dialog).getByLabelText("Read Maya's Gmail") as HTMLInputElement).checked).toBe(true);
  });

  it("keeps the dialog open and shows the error beside the field", async () => {
    setup({ createRoutine: async () => { throw new RoutineError("Enter a name for this routine.", "title"); } });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "x" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "y" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));

    expect((await within(dialog).findByRole("alert")).textContent).toBe("Enter a name for this routine.");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("sends the same request id when Create is pressed again", async () => {
    const { createRoutine } = setup({ createRoutine: async () => { throw new Error("Could not reach Draft."); } });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "x" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "y" } });
    for (let press = 0; press < 2; press++) await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));
    const ids = createRoutine.mock.calls.map((call) => (call[0] as CreateRoutineInput).requestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]!);
  });

  it("shows a time that has already passed beside When it runs", async () => {
    setup({ createRoutine: async () => { throw toRoutineError("in_the_past"); } });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "x" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "y" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));

    const when = within(dialog).getByRole("group", { name: "When it runs" });
    expect((await within(when).findByRole("alert")).textContent).toBe("That time has already passed. Pick a later time.");
  });

  it("gives focus back to New routine when the dialog closes", async () => {
    setup({ routines: [] });
    await ready();
    const newRoutine = screen.getByRole("button", { name: "New routine" });
    fireEvent.click(newRoutine);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(newRoutine);
  });

  it("hides New routine from view-only members", async () => {
    setup({ canEdit: false });
    await ready();
    expect(screen.queryByRole("button", { name: "New routine" })).toBeNull();
  });
});

describe("an agent that is not connected for routines", () => {
  const chooseCodex = async () => {
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Digest" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Summarize." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Agent and model" }));
    return dialog;
  };

  it("marks the agent in the picker, shows what to do, and blocks Create until it is connected", async () => {
    setup({ routines: [], agents: { claude: "connected", codex: "not_connected" }, renderAgentSetup: (harness) => (harness === "codex" ? <p>Connect Codex here</p> : null) });
    await ready();
    const dialog = await chooseCodex();
    expect(within(dialog).getByRole("menuitemradio", { name: /Codex/ }).textContent).toContain("Connect");
    expect(within(dialog).getByRole("menuitemradio", { name: /Claude Code/ }).textContent).not.toContain("Connect");

    expect(within(dialog).queryByText("Connect Codex here")).toBeNull();
    fireEvent.click(within(dialog).getByRole("menuitemradio", { name: /Codex/ }));
    expect(within(dialog).getByText("Connect Codex here")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Create routine" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says where to connect when the app has no way to do it here", async () => {
    setup({ routines: [], agents: { codex: "needs_reconnect" } });
    await ready();
    const dialog = await chooseCodex();
    fireEvent.click(within(dialog).getByRole("menuitemradio", { name: /Codex/ }));
    expect(within(dialog).getByRole("status").textContent).toContain("Codex is not connected for routines");
    expect((within(dialog).getByRole("button", { name: "Create routine" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("turns Create on once the setup reports the agent connected and the statuses are read again", async () => {
    const { response } = setup({
      routines: [],
      agents: { codex: "not_connected" },
      renderAgentSetup: (_harness, _status, refresh) => (
        <button type="button" onClick={refresh}>Finished connecting</button>
      ),
    });
    await ready();
    const dialog = await chooseCodex();
    fireEvent.click(within(dialog).getByRole("menuitemradio", { name: /Codex/ }));
    const create = within(dialog).getByRole("button", { name: "Create routine" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);

    response.agents = { codex: "connected" };
    fireEvent.click(within(dialog).getByRole("button", { name: "Finished connecting" }));
    await waitFor(() => expect(create.disabled).toBe(false));
    expect(within(dialog).queryByRole("button", { name: "Finished connecting" })).toBeNull();
  });

  it("does not block an agent the list says nothing about", async () => {
    setup({ routines: [] });
    await ready();
    const dialog = await chooseCodex();
    fireEvent.click(within(dialog).getByRole("menuitemradio", { name: /Codex/ }));
    expect((within(dialog).getByRole("button", { name: "Create routine" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("editing a routine", () => {
  const open = async (name = "Weekly digest") => {
    await ready();
    fireEvent.click(screen.getByRole("button", { name }));
    return screen.findByRole("dialog");
  };
  const save = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: "Save changes" }) as HTMLButtonElement;

  it("fills the fields with what the routine does now, and saves nothing until something changes", async () => {
    setup();
    const dialog = await open();
    expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe("Weekly digest");
    expect((within(dialog).getByLabelText("What should it do?") as HTMLTextAreaElement).value).toBe("Summarize the week.");
    expect(within(dialog).getByRole("button", { name: "Agent and model" }).textContent).toContain("Claude Code · Haiku");
    expect(save(dialog).disabled).toBe(true);
  });

  it("sends only the fields that changed and says past runs keep what they ran with", async () => {
    const { updateRoutine } = setup({ updateRoutine: async () => agentRoutine({ title: "Monday digest" }) });
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "  Monday digest " } });
    expect(within(dialog).getByText(/Past runs keep the prompt and agent they ran with/)).toBeTruthy();

    await act(async () => fireEvent.click(save(dialog)));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(updateRoutine.mock.calls[0]).toEqual(["digest", { title: "Monday digest" }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Monday digest" })).toBeTruthy();
  });

  it("keeps Save off for an empty prompt", async () => {
    setup();
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "   " } });
    expect(save(dialog).disabled).toBe(true);
  });

  it("changes the schedule and the prompt in one save", async () => {
    const { updateRoutine } = setup();
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Summarize Monday." } });
    fireEvent.change(within(dialog).getByLabelText("Time"), { target: { value: "07:15" } });
    await act(async () => fireEvent.click(save(dialog)));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(updateRoutine.mock.calls[0]![1]).toMatchObject({ prompt: "Summarize Monday.", when: { schedule: { preset: "daily", time: "07:15" } } });
  });

  it("moves a routine off its schedule onto triggers, and sends the schedule as off", async () => {
    const { updateRoutine } = setup({ connectedProviders: ["github"] });
    const dialog = await open();
    fireEvent.click(within(dialog).getByLabelText("When something happens"));
    fireEvent.click(within(dialog).getByLabelText("A pull request is opened"));
    await act(async () => fireEvent.click(save(dialog)));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(updateRoutine.mock.calls[0]![1]).toEqual({ when: { schedule: null, events: ["github.pull_request_opened"] } });
  });

  it("puts a triggered routine back on its schedule and clears its triggers", async () => {
    const { updateRoutine } = setup({
      connectedProviders: ["github"],
      routines: [agentRoutine({ agent: { ...agentRoutine().agent!, onSchedule: false, events: ["github.push"] } })],
    });
    const dialog = await open();
    fireEvent.click(within(dialog).getByLabelText("On a schedule"));
    await act(async () => fireEvent.click(save(dialog)));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(updateRoutine.mock.calls[0]![1]).toEqual({ when: { schedule: { preset: "daily", time: "09:00", timezone: "UTC" }, events: [] } });
  });

  it("shows the saved routine's next run straight away", async () => {
    const nextRunAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
    setup({ updateRoutine: async () => agentRoutine({ nextRunAt }) });
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Summarize Monday." } });
    await act(async () => fireEvent.click(save(dialog)));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("In 3 hours")).toBeTruthy();
  });

  it("shows a schedule error the API names beside that control", async () => {
    setup({ updateRoutine: async () => { throw toRoutineError("invalid_schedule", "when.schedule.time"); } });
    const dialog = await open();
    const time = within(dialog).getByLabelText("Time");
    fireEvent.change(time, { target: { value: "07:15" } });
    await act(async () => fireEvent.click(save(dialog)));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe("Enter a valid time.");
    expect(alert.closest("label")).toBe(time.closest("label"));
  });

  it("switches to a connected agent and drops the old model", async () => {
    const { updateRoutine } = setup({ agents: { claude: "connected", codex: "connected" } });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "Agent and model" }));
    fireEvent.click(within(dialog).getByRole("menuitemradio", { name: /Codex/ }));
    expect(save(dialog).disabled).toBe(false);

    await act(async () => fireEvent.click(save(dialog)));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(updateRoutine.mock.calls[0]![1]).toEqual({ harness: "codex", model: null, reasoningEffort: null, builtInTools: ["web_search"] });
  });

  it("blocks Save and shows the connect help when the new agent is not connected", async () => {
    setup({ agents: { claude: "connected", codex: "not_connected" }, renderAgentSetup: (harness) => (harness === "codex" ? <p>Connect Codex here</p> : null) });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "Agent and model" }));
    fireEvent.click(within(dialog).getByRole("menuitemradio", { name: /Codex/ }));
    expect(within(dialog).getByText("Connect Codex here")).toBeTruthy();
    expect(save(dialog).disabled).toBe(true);
  });

  it("keeps the dialog open and shows the server's message beside the field", async () => {
    setup({ updateRoutine: async () => { throw new RoutineError("Describe what the routine should do.", "prompt"); } });
    const dialog = await open();
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "New." } });
    await act(async () => fireEvent.click(save(dialog)));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Describe what the routine should do.");
  });

  it("is read-only for a view-only member", async () => {
    setup({ canEdit: false });
    const dialog = await open();
    expect(within(dialog).getByText("Summarize the week.")).toBeTruthy();
    expect(within(dialog).queryByLabelText("What should it do?")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Delete routine" })).toBeNull();
  });
});

describe("deleting a routine", () => {
  const open = async () => {
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Weekly digest" }));
    return screen.findByRole("dialog");
  };

  it("asks first, and Keep routine goes back without deleting", async () => {
    const { deleteRoutine } = setup();
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete routine" }));

    const confirm = within(dialog).getByRole("group", { name: "Confirm delete" });
    expect(within(confirm).getByText(/Its past runs stay/)).toBeTruthy();
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "Keep routine" }));

    fireEvent.click(within(confirm).getByRole("button", { name: "Keep routine" }));
    expect(within(dialog).queryByRole("group", { name: "Confirm delete" })).toBeNull();
    expect(deleteRoutine).not.toHaveBeenCalled();
  });

  it("deletes the routine, closes the dialog and takes it off the list", async () => {
    const { deleteRoutine } = setup();
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete routine" }));
    await act(async () => fireEvent.click(within(within(dialog).getByRole("group", { name: "Confirm delete" })).getByRole("button", { name: "Delete routine" })));

    await waitFor(() => expect(deleteRoutine).toHaveBeenCalledWith("digest"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "Weekly digest" })).toBeNull();
  });

  it("keeps the routine and says so when the delete fails", async () => {
    setup({ deleteRoutine: async () => { throw new RoutineError("This routine no longer exists. Refresh and try again."); } });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete routine" }));
    await act(async () => fireEvent.click(within(within(dialog).getByRole("group", { name: "Confirm delete" })).getByRole("button", { name: "Delete routine" })));

    expect((await within(dialog).findByRole("alert")).textContent).toContain("no longer exists");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("is not offered for a built-in routine", async () => {
    setup({ routines: [agentRoutine({ id: "sessions", taskType: "summarize_sessions", title: "Summarize coding sessions", agent: null })] });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Summarize coding sessions" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Delete routine" })).toBeNull();
  });
});

describe("run now and edit rights", () => {
  it("starts a run from the row", async () => {
    const { runRoutine } = setup();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: /Run .* now/ }));
    await waitFor(() => expect(runRoutine).toHaveBeenCalledWith("digest", expect.any(String)));
  });

  it("keeps the request id until a start is answered, then uses a new one", async () => {
    let answers = 0;
    const { runRoutine } = setup({ runRoutine: async () => { if (++answers === 1) throw new Error("Could not reach Draft."); return { status: "started", runId: "run-1", sessionId: "s-1" }; } });
    await ready();
    for (const press of [1, 2, 3]) {
      await waitFor(() => expect((screen.getByRole("button", { name: /Run .* now/ }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole("button", { name: /Run .* now/ }));
      await waitFor(() => expect(runRoutine).toHaveBeenCalledTimes(press));
    }
    const [first, second, third] = (runRoutine.mock.calls as unknown as Array<[string, string]>).map((call) => call[1]);
    expect(second).toBe(first!);
    expect(third).not.toBe(second!);
  });

  it("hides Run now and editing for a person with view-only access", async () => {
    setup({ routines: [agentRoutine({ canEdit: false })] });
    await ready();
    expect(screen.queryByRole("button", { name: /Run .* now/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: agentRoutine().title }));
    expect(await screen.findByText("You have view-only access to routines.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

describe("the run-now toast", () => {
  afterEach(() => mock.restore());

  it("says the run is queued, and does not say it started, when a run is in progress", async () => {
    const info = spyOn(toast, "info");
    const success = spyOn(toast, "success");
    setup({ runRoutine: async () => ({ status: "queued" }) });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: /Run .* now/ }));
    await waitFor(() => expect(info).toHaveBeenCalledWith("Queued. It runs when the current run ends."));
    expect(success).not.toHaveBeenCalled();
  });

  it("says the routine started when its run starts now", async () => {
    const success = spyOn(toast, "success");
    setup({ runRoutine: async () => ({ status: "started", runId: "run-1", sessionId: "s-1" }) });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: /Run .* now/ }));
    await waitFor(() => expect(success).toHaveBeenCalledWith("Weekly digest started.", expect.anything()));
  });
});

describe("what a routine can do", () => {
  it("shows each run's result under its time", async () => {
    const { getRoutineRuns } = setup();
    getRoutineRuns.mockImplementation(async () => [{ ...runs[0]!, result: "Posted in #general" }]);
    await ready();
    fireEvent.click(screen.getByRole("button", { name: agentRoutine().title }));
    expect(await screen.findByText("Posted in #general")).toBeTruthy();
  });

  it("turns posting off with null and keeps the other abilities", async () => {
    const { updateRoutine } = setup({ routines: [agentRoutine({ agent: { ...agentRoutine().agent!, canNotify: true, postChannels: "joined" } })] });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: agentRoutine().title }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit access" }));
    fireEvent.click(screen.getByLabelText("Post in Slack"));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledWith("digest", { postChannels: null }));
  });

  it("will not save Only these channels with none picked", async () => {
    setup();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: agentRoutine().title }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit access" }));
    fireEvent.click(screen.getByLabelText("Post in Slack"));
    fireEvent.click(screen.getByLabelText("Only these channels"));
    expect(await screen.findByText("Pick at least one channel.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await screen.findByLabelText("#eng"));
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("grants write access to the picked GitHub repos", async () => {
    const { updateRoutine } = setup();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: agentRoutine().title }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit access" }));
    fireEvent.click(screen.getByLabelText("Work in GitHub repos"));
    fireEvent.click(screen.getByLabelText("Push branches and open pull requests"));
    fireEvent.click(await screen.findByLabelText("acme/app"));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledWith("digest", { github: { repos: ["acme/app"], access: "write" } }));
  });
});

describe("when a routine runs", () => {
  afterEach(() => window.localStorage.clear());

  async function openNew(options: Parameters<typeof setup>[0] = {}) {
    const result = setup({ routines: [], ...options });
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "New routine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Meeting notes" } });
    fireEvent.change(within(dialog).getByLabelText("What should it do?"), { target: { value: "Send the action items." } });
    return { ...result, dialog };
  }

  it("runs on a trigger instead of the schedule, and says so in the preview", async () => {
    const { createRoutine, dialog } = await openNew({ connectedProviders: ["fireflies"] });
    fireEvent.click(within(dialog).getByLabelText("When something happens"));
    expect(within(dialog).getByText("Runs only when someone presses Run now")).toBeTruthy();
    fireEvent.click(within(dialog).getByLabelText("A Fireflies meeting is summarized"));
    expect(within(dialog).getByText("Starts after every Fireflies meeting is summarized")).toBeTruthy();
    expect(within(dialog).queryByText(/email arrives/i)).toBeNull();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));
    await waitFor(() => expect(createRoutine).toHaveBeenCalledTimes(1));
    expect(createRoutine.mock.calls[0]![0]).toMatchObject({ when: { schedule: null, events: ["fireflies.meeting_summarized"] } });
  });

  it("offers to connect Fireflies instead of a trigger that cannot fire", async () => {
    const onReconnect = mock(() => {});
    const { dialog } = await openNew({ connectedProviders: [], onReconnect });
    fireEvent.click(within(dialog).getByLabelText("When something happens"));
    expect(within(dialog).queryByLabelText("A Fireflies meeting is summarized")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect Fireflies" }));
    expect(onReconnect).toHaveBeenCalled();
  });

  it("starts with the agent the person can use", async () => {
    const { dialog } = await openNew({ agents: { claude: "not_connected", codex: "connected" } });
    expect(within(dialog).getByRole("button", { name: "Agent and model" }).textContent).toMatch(/Codex/);
  });

  it("starts with what its connections allow, grouped by connection, and saves that", async () => {
    const onReconnect = mock(() => {});
    const { createRoutine, dialog } = await openNew({ connectedProviders: ["slack"], onReconnect });
    expect(within(dialog).getByText("Slack · posts, messages")).toBeTruthy();
    expect(within(dialog).getByText("GitHub not connected")).toBeTruthy();
    expect(within(dialog).getByText("Posts in any Slack channel Draft is in")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit access" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect GitHub" }));
    expect(onReconnect).toHaveBeenCalled();
    fireEvent.click(within(dialog).getByLabelText("Message teammates"));
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create routine" })));
    await waitFor(() => expect(createRoutine).toHaveBeenCalledTimes(1));
    expect(createRoutine.mock.calls[0]![0]).toMatchObject({ postChannels: "joined" });
    expect(createRoutine.mock.calls[0]![0]).toHaveProperty("canNotify", false);
  });
});


describe("built-in routine editing", () => {
  for (const taskType of ["synthesize_workspace", "summarize_sessions"]) {
    it(`edits ${taskType} using the shared composer without agent-only controls`, async () => {
      const routine = agentRoutine({ taskType, agent: null, builtIn: { harness: "claude", model: "haiku", prompt: "Original instructions." } });
      const { updateRoutine } = setup({ routines: [routine], initialOpenId: routine.id });
      const editor = await screen.findByRole("dialog");
      // The context update's text is guidance for its steps. A summary's is still the request.
      const field = () => within(editor).getByLabelText(taskType === "synthesize_workspace" ? /^Guidance/ : "What should it do?");
      expect(field()).toBeTruthy();
      expect(within(editor).getByRole("button", { name: "Agent and model" })).toBeTruthy();
      expect(within(editor).queryByRole("textbox", { name: "Name" })).toBeNull();
      expect(within(editor).queryByRole("button", { name: "Delete routine" })).toBeNull();
      expect(within(editor).queryByText("Runs", { selector: "h3" })).toBeNull();
      fireEvent.change(field(), { target: { value: "Focus on customer decisions." } });
      fireEvent.click(within(editor).getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(updateRoutine).toHaveBeenCalledWith("digest", { prompt: "Focus on customer decisions." }));
    });
  }
});


it("switches a built-in routine to Codex without changing its tool permissions", async () => {
  const routine = agentRoutine({ taskType: "synthesize_workspace", agent: null, builtIn: { harness: "claude", model: "haiku", prompt: "Focus on decisions." } });
  const { updateRoutine } = setup({ routines: [routine], initialOpenId: routine.id, agents: { claude: "connected", codex: "connected" } });
  const editor = await screen.findByRole("dialog");
  fireEvent.click(within(editor).getByRole("button", { name: "Agent and model" }));
  fireEvent.click(within(editor).getByRole("menuitemradio", { name: /Codex/ }));
  await act(async () => fireEvent.click(within(editor).getByRole("button", { name: "Save changes" })));
  await waitFor(() => expect(updateRoutine).toHaveBeenCalledWith("digest", { harness: "codex", model: null, reasoningEffort: null }));
});
