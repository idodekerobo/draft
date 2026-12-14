import { afterEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DraftApiProvider, type DraftApi } from "../query/api";
import { RunDetailView, describeFailure, describeUsage, stepLabel } from "./RunDetailView";
import type { RunDetail, StepRunDetail } from "./run-detail-types";

afterEach(() => { cleanup(); mock.restore(); sessionStorage.clear(); });

const usage = { inputTokens: 1_200, outputTokens: 340, cacheReadTokens: 800, cacheWriteTokens: 0, costUsd: 0.07 };
const stepRun = (overrides: Partial<StepRunDetail> = {}): StepRunDetail => ({
  id: "r1", status: "succeeded", attempt: 1, label: "", startedAt: "2026-11-26T01:00:00.000Z", completedAt: "2026-11-26T01:00:42.000Z", summary: null, failureCode: null, usage: null, documentsChanged: [], hasTranscript: false, ...overrides,
});
const run = (overrides: Partial<RunDetail> = {}): RunDetail => ({
  id: "run-1", kind: "synthesis", status: "succeeded", outcome: "changed", summary: "Updated two documents.", routineId: null, routineTitle: null,
  startedAt: "2026-11-26T01:00:00.000Z", completedAt: "2026-11-26T01:05:00.000Z", failureCode: null, failedStep: null, usage: usage, documentsChanged: ["company/about.md"],
  steps: [
    { key: "capture", status: "done", runs: [stepRun({ id: "c1", label: "3 sources", summary: "Three facts" })] },
    { key: "reconcile", status: "done", runs: [stepRun({ id: "r1", label: "company/about.md", documentsChanged: ["company/about.md"] })] },
    { key: "organize", status: "done", runs: [stepRun({ id: "o1" })] },
  ], ...overrides,
});

function renderView(api: Partial<DraftApi>, onBack = () => {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DraftApiProvider api={api as DraftApi}>
        <RunDetailView workspaceId="ws-1" runId="run-1" onBack={onBack} />
      </DraftApiProvider>
    </QueryClientProvider>,
  );
}

test("says it is loading, then shows the run's title, state and each step in order", async () => {
  renderView({ getRunDetail: async () => run() });
  expect(screen.getByRole("status", { name: "Loading this run" })).toBeTruthy();
  await screen.findByRole("heading", { name: "Context update" });
  expect(screen.getByText(/Completed, Nov 26/)).toBeTruthy();
  const steps = within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem").filter((item) => item.classList.contains("ui-run-step"));
  expect(steps.map((item) => item.querySelector(".ui-run-step__name")!.textContent)).toEqual(["Capture", "Reconcile", "Organize"]);
  expect(steps.map((item) => item.querySelector(".ui-run-step__status")!.textContent)).toEqual(["Done · 42s", "Done · 42s", "Done · 42s"]);
  expect(screen.getByText("Updated two documents.")).toBeTruthy();
});

test("uses the routine's own title, and a plain word for a custom step", async () => {
  renderView({ getRunDetail: async () => run({ kind: "routine", routineTitle: "Weekly digest", steps: [{ key: "draft_reply", status: "done", runs: [] }] }) });
  await screen.findByRole("heading", { name: "Weekly digest" });
  expect(screen.getByText("Draft reply")).toBeTruthy();
  expect(stepLabel("draft_reply")).toBe("Draft reply");
  expect(stepLabel("capture")).toBe("Capture");
});

test("a run that failed halfway says where it stopped, what finished and what stays", async () => {
  renderView({ getRunDetail: async () => run({
    status: "failed", outcome: "failure", failedStep: "reconcile", documentsChanged: ["memory/days/2026-11-26.md"], summary: "Step reconcile failed",
    steps: [
      { key: "capture", status: "done", runs: [stepRun({ id: "c1" })] },
      { key: "reconcile", status: "failed", runs: [stepRun({ id: "r1", status: "failed", attempt: 2, label: "company/about.md", failureCode: "claude_exit" })] },
      { key: "organize", status: "not_run", runs: [] },
    ],
  }) });
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Stopped at the reconcile step");
  expect(alert.textContent).toContain("1 of 3 steps finished");
  expect(alert.textContent).toContain("Documents already updated stay updated: memory/days/2026-11-26.md");
  expect(alert.textContent).toContain("Sources that were not read stay pending for the next run.");
  // The failed step is open already, so the reason is in view.
  expect(screen.getByText("The agent stopped before it finished.")).toBeTruthy();
  expect(screen.getByText(/Attempt 2/)).toBeTruthy();
  expect(screen.getByText("Not run")).toBeTruthy();
  expect(screen.getByText(/Failed/, { selector: ".ui-run-step__status" })).toBeTruthy();
});

test("says no documents changed when a failed run changed none, and does not promise a retry for a routine", async () => {
  renderView({ getRunDetail: async () => run({ kind: "routine", routineTitle: "Digest", status: "failed", failedStep: "collect", documentsChanged: [], steps: [{ key: "collect", status: "failed", runs: [] }] }) });
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("No documents were changed.");
  expect(alert.textContent).not.toContain("pending for the next run");
});

test("shows a run that is going with steps waiting, and no documents yet", async () => {
  renderView({ getRunDetail: async () => run({ status: "running", outcome: null, summary: null, completedAt: null, documentsChanged: [], usage: null, steps: [
    { key: "capture", status: "running", runs: [stepRun({ id: "c1", status: "running", completedAt: null })] },
    { key: "reconcile", status: "waiting", runs: [] },
    { key: "organize", status: "waiting", runs: [] },
  ] }) });
  await screen.findByText(/In progress/);
  expect(screen.getAllByText("Waiting")).toHaveLength(2);
  expect(screen.getByText("Running", { selector: ".ui-run-step__status" })).toBeTruthy();
  expect(screen.getByText("None yet")).toBeTruthy();
});

test("shows a step the run had no work for as skipped", async () => {
  renderView({ getRunDetail: async () => run({ steps: [{ key: "capture", status: "done", runs: [stepRun()] }, { key: "reconcile", status: "skipped", runs: [] }] }) });
  await screen.findByText("Skipped, nothing to do");
});

test("a step's runs open and close, and show what each did, the documents changed and the tokens used", async () => {
  renderView({ getRunDetail: async () => run({ steps: [{ key: "reconcile", status: "done", runs: [stepRun({ id: "r1", label: "company/about.md", usage, documentsChanged: ["company/about.md"], summary: "Updated the headcount" })] }] }) });
  const toggle = await screen.findByRole("button", { name: /Reconcile/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("company/about.md", { selector: ".ui-run-step__run-label" })).toBeTruthy();
  expect(screen.getByText("Changed company/about.md")).toBeTruthy();
  expect(screen.getByText("Updated the headcount")).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.getByText("Updated the headcount", { selector: ".ui-run-step__purpose" })).toBeTruthy();
});

test("shows the tokens for the whole run, and the documents it changed", async () => {
  renderView({ getRunDetail: async () => run({ documentsChanged: ["a.md", "b.md"] }) });
  await screen.findByText("Documents changed");
  expect(screen.getByText("a.md, b.md")).toBeTruthy();
  expect(screen.getByText("Documents changed").compareDocumentPosition(screen.getByText("Usage")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText("Usage").compareDocumentPosition(screen.getByRole("list", { name: "Steps" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByText("Usage"));
  expect(screen.getByText(/2,000 tokens in, 340 out/)).toBeTruthy();
});

test("a run from before steps existed says so", async () => {
  renderView({ getRunDetail: async () => run({ steps: [] }) });
  await screen.findByText("This run did not use steps.");
});

test("restores expanded steps and the selected transcript after leaving Activity", async () => {
  const api: Partial<DraftApi> = {
    getRunDetail: async () => run({ steps: [
      { key: "capture", status: "done", runs: [stepRun({ id: "capture" })] },
      { key: "reconcile", status: "done", runs: [stepRun({ id: "first", label: "First", hasTranscript: true }), stepRun({ id: "second", label: "Second", hasTranscript: true })] },
    ] }),
    getRunTranscript: async () => ({ events: [{ seq: 1, source_id: "1", kind: "assistant_text", payload: { text: "Transcript contents" }, created_at: "" }], nextCursor: null, unreadable: false }),
  };
  renderView(api);
  fireEvent.click(await screen.findByRole("button", { name: /Reconcile/ }));
  fireEvent.click(screen.getByRole("button", { name: "Show transcript for Second" }));
  fireEvent.click(await screen.findByRole("button", { name: "Open full transcript" }));
  await screen.findByRole("heading", { name: "Reconcile · Second" });
  await waitFor(() => expect(sessionStorage.getItem("draft.activity.run-view.ws-1.run-1")).toContain('"selectedRunId":"second"'));
  cleanup();
  renderView(api);
  await screen.findByRole("heading", { name: "Reconcile · Second" });
  fireEvent.click(screen.getByRole("button", { name: "Back to run" }));
  expect(screen.getByRole("button", { name: /Reconcile/ }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: "Hide transcript for Second" })).toBeTruthy();
});

test("shows a transcript preview, opens the full transcript and loads more", async () => {
  const event = (seq: number, text: string) => ({ seq, source_id: String(seq), kind: "assistant_text" as const, payload: { text }, created_at: "" });
  const getRunTranscript = mock(async (_id: string, cursor?: number) => cursor === undefined
    ? { events: [{ ...event(1, "Summarize these sources"), kind: "user_message" as const }, event(2, "I read the sources.")], nextCursor: 50, unreadable: false }
    : { events: [event(51, "The final result.")], nextCursor: null, unreadable: false });
  renderView({ getRunDetail: async () => run({ steps: [{ key: "capture", status: "done", runs: [stepRun({ hasTranscript: true })] }] }), getRunTranscript });
  await screen.findByText("I read the sources.");
  expect(screen.getByText("Summarize these sources")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Transcript preview" }).getAttribute("tabindex")).toBe("0");
  fireEvent.click(screen.getByRole("button", { name: "Open full transcript" }));
  await screen.findByRole("heading", { name: "Capture" });
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByText("The final result.");
  expect(getRunTranscript).toHaveBeenCalledWith("r1", 50);
  fireEvent.click(screen.getByRole("button", { name: "Back to run" }));
  expect(screen.getByRole("button", { name: /Capture/ }).getAttribute("aria-expanded")).toBe("true");
  await waitFor(() => expect(document.activeElement === screen.getByRole("button", { name: /Capture/ })).toBe(true));
});

test("pairs tool activity across transcript pages", async () => {
  const event = (seq: number, kind: "tool_use" | "tool_result", payload: Record<string, unknown>) => ({ seq, source_id: String(seq), kind, payload, created_at: "" });
  const getRunTranscript = mock(async (_id: string, cursor?: number) => cursor === undefined
    ? { events: [event(1, "tool_use", { name: "Read", input: { file_path: "report.md" }, tool_use_id: "read-1" })], nextCursor: 50, unreadable: false }
    : { events: [event(2, "tool_result", { tool_use_id: "read-1", content: "Document contents", is_error: false })], nextCursor: null, unreadable: false });
  renderView({ getRunDetail: async () => run({ steps: [{ key: "capture", status: "done", runs: [stepRun({ hasTranscript: true })] }] }), getRunTranscript });
  fireEvent.click(await screen.findByRole("button", { name: "Open full transcript" }));
  expect(screen.queryByText("· running")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await waitFor(() => expect(getRunTranscript).toHaveBeenCalledWith("r1", 50));
  fireEvent.click(await screen.findByText("Read"));
  await screen.findByText("Document contents");
});

test("loads only the selected transcript when a step has multiple runs", async () => {
  const getRunTranscript = mock(async (id: string) => ({ events: [{ seq: 1, source_id: id, kind: "assistant_text" as const, payload: { text: `Finished ${id}` }, created_at: "" }], nextCursor: null, unreadable: false }));
  renderView({ getRunDetail: async () => run({ steps: [{ key: "reconcile", status: "done", runs: [stepRun({ id: "a", label: "a.md", hasTranscript: true }), stepRun({ id: "b", label: "b.md", hasTranscript: true })] }] }), getRunTranscript });
  fireEvent.click(await screen.findByRole("button", { name: "Show transcript for b.md" }));
  await screen.findByText("Finished b");
  expect(getRunTranscript).toHaveBeenCalledTimes(1);
  expect(getRunTranscript).toHaveBeenCalledWith("b", undefined);
  fireEvent.click(screen.getByRole("button", { name: "Show transcript for a.md" }));
  await screen.findByText("Finished a");
  const ids = Array.from(document.querySelectorAll("[id]")).map((element) => element.id);
  expect(new Set(ids).size).toBe(ids.length);
});

test("a transcript that cannot load offers to try again", async () => {
  let calls = 0;
  const getRunTranscript = mock(async () => { calls += 1; if (calls === 1) throw new Error("down"); return { events: [{ seq: 1, source_id: "1", kind: "assistant_text" as const, payload: { text: "All done" }, created_at: "" }], nextCursor: null, unreadable: false }; });
  renderView({ getRunDetail: async () => run({ steps: [{ key: "capture", status: "done", runs: [stepRun({ hasTranscript: true })] }] }), getRunTranscript });
  await screen.findByText(/Could not load what it did/);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("All done");
  expect(screen.getByText("Prompt unavailable for this run.")).toBeTruthy();
});

test("distinguishes an unreadable saved transcript from an empty one", async () => {
  renderView({ getRunDetail: async () => run({ steps: [{ key: "capture", status: "done", runs: [stepRun({ hasTranscript: true })] }] }), getRunTranscript: async () => ({ events: [], nextCursor: null, unreadable: true }) });
  await screen.findByText("This transcript could not be displayed.");
  expect(screen.queryByText("No transcript was saved for this run.")).toBeNull();
});

test("a run that cannot load says so and can try again", async () => {
  let calls = 0;
  const getRunDetail = mock(async () => { calls += 1; if (calls === 1) throw new Error("down"); return run(); });
  renderView({ getRunDetail });
  expect((await screen.findByRole("alert")).textContent).toContain("Could not load this run");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("heading", { name: "Context update" });
});

test("an app that cannot show steps says so instead of loading for ever", async () => {
  renderView({});
  expect((await screen.findByRole("alert")).textContent).toContain("Could not load this run");
});

test("Back goes back to Activity", async () => {
  const onBack = mock(() => {});
  renderView({ getRunDetail: async () => run() }, onBack);
  await screen.findByRole("heading", { name: "Context update" });
  fireEvent.click(await screen.findByRole("button", { name: "Back to Activity" }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("describes failures and usage in plain words", () => {
  expect(describeFailure("step_run_stale")).toBe("It did not report back in time.");
  expect(describeFailure("codex_exit")).toBe("The agent stopped before it finished.");
  expect(describeFailure("weird_code")).toBe("It failed (weird_code).");
  expect(describeFailure(null)).toBe("It did not finish.");
  expect(describeUsage(null)).toBeNull();
  expect(describeUsage({ ...usage, costUsd: null })).toBe("2,000 tokens in, 340 out");
});

test("waits for the run to settle: a run in progress is read again", async () => {
  const getRunDetail = mock(async () => run({ status: "running", outcome: null, completedAt: null, steps: [] }));
  renderView({ getRunDetail });
  await screen.findByText(/In progress/);
  await waitFor(() => expect(getRunDetail.mock.calls.length).toBeGreaterThanOrEqual(1));
});
