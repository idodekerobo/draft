"use client";

import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useDraftApi } from "../query/api";
import { runDetailQueryOptions, runTranscriptQueryOptions } from "../query/options";
import { SessionStream } from "../live-sessions/SessionStream";
import { buildStreamItems } from "../live-sessions/stream-items";
import type { RunDetail, RunStepDetail, RunUsageSummary, StepRunDetail, StepStatus } from "./run-detail-types";
import { SkeletonLines } from "../loading/Skeleton";

const IN_PROGRESS = new Set(["queued", "preparing", "running", "validating", "committing"]);

const KNOWN_STEPS: Record<string, string> = { capture: "Capture", reconcile: "Reconcile", organize: "Organize" };

export function stepLabel(key: string): string {
  const known = KNOWN_STEPS[key];
  if (known) return known;
  const words = key.replace(/_/g, " ").trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : "Step";
}

const STEP_STATUS: Record<StepStatus, { word: string; dot: string }> = {
  done: { word: "Done", dot: "connected" },
  running: { word: "Running", dot: "pending" },
  waiting: { word: "Waiting", dot: "idle" },
  failed: { word: "Failed", dot: "error" },
  skipped: { word: "Skipped, nothing to do", dot: "idle" },
  not_run: { word: "Not run", dot: "idle" },
};

const RUN_STATUS_WORD: Record<string, string> = { succeeded: "Done", failed: "Failed", stale: "Failed", cancelled: "Cancelled", queued: "Waiting" };

/** Plain words for why a step run stopped. A code Draft does not know is shown as it is. */
export function describeFailure(code: string | null): string {
  switch (code) {
    case null: return "It did not finish.";
    case "step_run_stale": return "It did not report back in time.";
    case "step_launch_failed": return "It could not start.";
    case "claude_exit": case "codex_exit": return "The agent stopped before it finished.";
    case "claude_error": case "codex_error": return "The agent reported an error.";
    case "timeout": return "It took too long and was stopped.";
    case "incomplete_result": return "The agent stopped without an answer.";
    case "step_result_invalid": return "Its answer was not in the right form.";
    default: return `It failed (${code}).`;
  }
}

const formatCount = (value: number) => value.toLocaleString();

export function describeUsage(usage: RunUsageSummary | null): string | null {
  if (!usage) return null;
  const tokens = `${formatCount(usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens)} tokens in, ${formatCount(usage.outputTokens)} out`;
  return usage.costUsd !== null ? `${tokens}, about $${usage.costUsd.toFixed(2)}` : tokens;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} at ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

function formatDuration(start: string | null, end: string | null): string | null {
  if (!start || !end) return null;
  const seconds = (new Date(end).getTime() - new Date(start).getTime()) / 1000;
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 90) return `${Math.round(seconds)}s`;
  return `${Math.round(seconds / 60)} min`;
}

function Transcript({ workspaceId, runId, full = false, onOpen }: { workspaceId: string; runId: string; full?: boolean; onOpen?: (trigger: HTMLElement) => void }) {
  const api = useDraftApi();
  const transcript = useInfiniteQuery(runTranscriptQueryOptions(api, workspaceId, runId));
  if (transcript.isPending) return <SkeletonLines label="Loading what it did" />;
  if (!transcript.data) return <p className="ui-error" role="alert">Could not load what it did. <button type="button" className="ui-link" onClick={() => void transcript.refetch()}>Try again</button></p>;
  const events = transcript.data.pages.flatMap((page) => page.events);
  const unreadable = transcript.data.pages.some((page) => page.unreadable);
  if (events.length === 0 && !transcript.hasNextPage) return <p className="ui-muted">{unreadable ? "This transcript could not be displayed." : "No transcript was saved for this run."}</p>;
  const items = buildStreamItems(events);
  return (
    <div role="region" aria-label="Transcript" className={full ? "ui-run__transcript-full" : "ui-run__transcript-view"}>
      {unreadable && <p className="ui-muted">Some transcript entries could not be displayed.</p>}
      {events[0]?.kind !== "user_message" && <p className="ui-muted">Prompt unavailable for this run.</p>}
      <div className={full ? undefined : "ui-run__transcript-preview"} tabIndex={full ? undefined : 0} role={full ? undefined : "region"} aria-label={full ? undefined : "Transcript preview"}><SessionStream idPrefix={`step-${runId}-`} ownerName="Prompt" settled showEmpty={false} items={items} /></div>
      {full && transcript.hasNextPage && <button type="button" className="ui-link" disabled={transcript.isFetchingNextPage} onClick={() => void transcript.fetchNextPage()}>{transcript.isFetchingNextPage ? "Loading…" : "Load more"}</button>}
      {full && transcript.isFetchNextPageError && <p className="ui-error" role="alert">Could not load more. Try again.</p>}
      {!full && <button type="button" className="ui-link ui-run__open-transcript" onClick={(event) => onOpen?.(event.currentTarget)}>Open full transcript</button>}
    </div>
  );
}

function StepRun({ run, workspaceId, onOpen, suspended, multiple, savedOpen, onToggle }: { run: StepRunDetail; workspaceId: string; onOpen: (trigger: HTMLElement) => void; suspended: boolean; multiple: boolean; savedOpen: boolean | undefined; onToggle: (open: boolean) => void }) {
  const failed = run.status === "failed" || run.status === "stale";
  const expanded = savedOpen ?? (!multiple || failed);
  const transcriptId = useId();
  const meta = [
    RUN_STATUS_WORD[run.status] ?? "Running",
    run.attempt > 1 ? `Attempt ${run.attempt}` : null,
    formatDuration(run.startedAt, run.completedAt),
  ].filter(Boolean).join(", ");
  return (
    <li className="ui-run-step__run">
      <p className="ui-run-step__run-line">{run.label && <><span className="ui-run-step__run-label">{run.label}</span> · </>}<span className="ui-muted">{meta}</span></p>
      {failed && <p className="ui-run-step__run-failure">{describeFailure(run.failureCode)}</p>}
      {!failed && run.summary && <p className="ui-muted">{run.summary}</p>}
      {run.documentsChanged.length > 0 && <p className="ui-muted">Changed {run.documentsChanged.join(", ")}</p>}
      {multiple && run.hasTranscript && !IN_PROGRESS.has(run.status) && <button type="button" className="ui-link" aria-expanded={expanded} aria-controls={transcriptId} onClick={() => onToggle(!expanded)}>{expanded ? "Hide transcript" : "Show transcript"}<span className="ui-visually-hidden"> for {run.label || "run"}{run.attempt > 1 ? `, attempt ${run.attempt}` : ""}</span></button>}
      {!run.hasTranscript && !IN_PROGRESS.has(run.status) && <p className="ui-muted">No transcript was saved for this run.</p>}
      <div id={transcriptId} hidden={!expanded}>
        {expanded && (IN_PROGRESS.has(run.status) ? <p className="ui-muted">The transcript will appear when this run finishes.</p> : run.hasTranscript && !suspended && <Transcript workspaceId={workspaceId} runId={run.id} onOpen={onOpen} />)}
      </div>
    </li>
  );
}

function Step({ step, index, workspaceId, onOpen, suspended, state, setState }: { step: RunStepDetail; index: number; workspaceId: string; onOpen: (run: StepRunDetail, name: string, trigger: HTMLElement | null) => void; suspended: boolean; state: RunViewState; setState: Dispatch<SetStateAction<RunViewState>> }) {
  const open = state.steps[step.key] ?? (index === 0 || step.status === "failed");
  const panelId = useId();
  const status = STEP_STATUS[step.status];
  const failedRuns = step.runs.filter((run) => run.status === "failed" || run.status === "stale").length;
  const singleRun = step.runs.length === 1 ? step.runs[0] : undefined;
  const duration = singleRun && formatDuration(singleRun.startedAt, singleRun.completedAt);
  return (
    <li className={`ui-run-step${step.status === "failed" ? " ui-run-step--failed" : ""}`}>
      <button type="button" className="ui-run-step__head" aria-expanded={step.runs.length ? open : undefined} aria-controls={step.runs.length ? panelId : undefined} disabled={step.runs.length === 0} onClick={() => setState((previous) => ({ ...previous, steps: { ...previous.steps, [step.key]: !open } }))}>
        <span className={`ui-dot ui-dot--${status.dot}`} aria-hidden="true" />
        <span className="ui-run-step__text">
          <span className="ui-run-step__name">{stepLabel(step.key)}</span>
          {step.runs.length > 1 ? <span className="ui-run-step__purpose">{step.runs.length} runs{failedRuns ? ` · ${failedRuns} failed` : ""}</span> : singleRun?.summary && !open ? <span className="ui-run-step__purpose">{singleRun.summary}</span> : null}
        </span>
        <span className="ui-run-step__status">{status.word}{duration && <> · {duration}</>}</span>
        {step.runs.length > 0 && <span aria-hidden="true" className="ui-run-step__chevron">{open ? "⌄" : "›"}</span>}
      </button>
      {step.runs.length > 0 && <ul id={panelId} className="ui-run-step__runs" hidden={!open}>{open && step.runs.map((run) => <StepRun key={run.id} run={run} workspaceId={workspaceId} multiple={step.runs.length > 1} suspended={suspended} savedOpen={state.runs[run.id]} onToggle={(value) => setState((previous) => ({ ...previous, runs: { ...previous.runs, [run.id]: value } }))} onOpen={(trigger) => onOpen(run, stepLabel(step.key), trigger.closest(".ui-run-step")?.querySelector<HTMLElement>(".ui-run-step__head") ?? null)} />)}</ul>}
    </li>
  );
}

function stateOf(detail: RunDetail): { word: string; dot: string } {
  if (IN_PROGRESS.has(detail.status)) return { word: "In progress", dot: "pending" };
  if (detail.status === "succeeded") return { word: "Completed", dot: "connected" };
  if (detail.status === "cancelled") return { word: "Cancelled", dot: "idle" };
  return { word: "Failed", dot: "error" };
}

/** Says where a failed run stopped, what finished before, and what that means for the documents. */
function FailureNotice({ detail }: { detail: RunDetail }) {
  const failed = detail.steps.find((step) => step.key === detail.failedStep);
  const finished = detail.steps.filter((step) => step.status === "done" || step.status === "skipped").length;
  return (
    <div className="ui-run__notice" role="alert">
      <p className="ui-run__notice-title">{failed ? `Stopped at the ${stepLabel(failed.key).toLowerCase()} step` : "This run did not finish"}</p>
      <p>
        {detail.steps.length > 0 && `${finished} of ${detail.steps.length} steps finished. `}
        {detail.documentsChanged.length > 0 ? `Documents already updated stay updated: ${detail.documentsChanged.join(", ")}.` : "No documents were changed."}
        {detail.kind === "synthesis" && " Sources that were not read stay pending for the next run."}
      </p>
    </div>
  );
}

type RunViewState = { steps: Record<string, boolean>; runs: Record<string, boolean>; selectedRunId: string | null };

function readRunViewState(key: string): RunViewState {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (value && typeof value === "object" && value.steps && typeof value.steps === "object" && value.runs && typeof value.runs === "object") return { steps: value.steps, runs: value.runs, selectedRunId: typeof value.selectedRunId === "string" ? value.selectedRunId : null };
  } catch {}
  return { steps: {}, runs: {}, selectedRunId: null };
}

/** One run of a routine or of synthesis, with its steps. It opens from Activity, and Back returns there. */
export function RunDetailView({ workspaceId, runId, onBack }: { workspaceId: string; runId: string; onBack: () => void }) {
  const api = useDraftApi();
  const query = useQuery(runDetailQueryOptions(api, workspaceId, runId));
  const titleId = useId();
  const stateKey = `draft.activity.run-view.${workspaceId}.${runId}`;
  const [viewState, setViewState] = useState<RunViewState>({ steps: {}, runs: {}, selectedRunId: null });
  const [restored, setRestored] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const transcriptTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => { setViewState(readRunViewState(stateKey)); setRestored(true); }, [stateKey]);
  useEffect(() => { if (!restored) return; try { sessionStorage.setItem(stateKey, JSON.stringify(viewState)); } catch {} }, [stateKey, viewState, restored]);
  useEffect(() => { if (viewState.selectedRunId) transcriptTitle.current?.focus(); }, [viewState.selectedRunId, query.data]);

  const header = (title: string) => (
    <header className="ui-run__head">
      <button type="button" className="ui-run__back" aria-label="Back to Activity" onClick={onBack}><span aria-hidden="true">←</span> Activity</button>
      <h1 id={titleId} className="ui-run__title">{title}</h1>
    </header>
  );

  if (query.isPending) return <section aria-labelledby={titleId}>{header("Run")}<SkeletonLines label="Loading this run" lines={5} /></section>;
  if (query.isError) {
    return (
      <section aria-labelledby={titleId}>
        {header("Run")}
        <p className="ui-error" role="alert">Could not load this run. <button type="button" className="ui-link" onClick={() => void query.refetch()}>Try again</button></p>
      </section>
    );
  }

  const detail = query.data;
  const selectedStep = detail.steps.find((step) => step.runs.some((run) => run.id === viewState.selectedRunId));
  const selectedRun = selectedStep?.runs.find((run) => run.id === viewState.selectedRunId);
  const selected = selectedStep && selectedRun ? { run: selectedRun, name: stepLabel(selectedStep.key) } : null;
  const state = stateOf(detail);
  const title = detail.routineTitle ?? (detail.kind === "synthesis" ? "Context update" : "Run");
  const meta = [state.word, detail.startedAt ? formatWhen(detail.startedAt) : null, formatDuration(detail.startedAt, detail.completedAt)].filter(Boolean).join(", ");
  const usage = describeUsage(detail.usage);

  return (
    <>
    {selected && <section className="ui-run"><header className="ui-run__head"><button type="button" className="ui-run__back" aria-label="Back to run" onClick={() => { setViewState((previous) => ({ ...previous, selectedRunId: null })); requestAnimationFrame(() => returnFocus.current?.focus()); }}><span aria-hidden="true">←</span> {title}</button><h1 ref={transcriptTitle} tabIndex={-1} className="ui-run__title">{selected.name}{selected.run.label ? ` · ${selected.run.label}` : ""}</h1></header><Transcript workspaceId={workspaceId} runId={selected.run.id} full /></section>}
    <section aria-labelledby={titleId} className="ui-run" hidden={!!selected}>
      {header(title)}
      <div className="ui-run__overview">
        <p className="ui-run__status"><span className={`ui-dot ui-dot--${state.dot}`} aria-hidden="true" />{meta}</p>
        {detail.status === "failed" || detail.status === "stale" ? <FailureNotice detail={detail} /> : detail.summary && <p className="ui-run__summary">{detail.summary}</p>}
        <dl className="ui-run__totals">
          <dt>Documents changed</dt>
          <dd>{detail.documentsChanged.length > 0 ? detail.documentsChanged.join(", ") : IN_PROGRESS.has(detail.status) ? "None yet" : "None"}</dd>
        </dl>
        {usage && <details className="ui-run__usage"><summary>Usage</summary><p>{usage}</p></details>}
      </div>
      {detail.steps.length === 0 ? (
        <p className="ui-muted">This run did not use steps.</p>
      ) : (
        <ol className="ui-run__steps" aria-label="Steps">
          {detail.steps.map((step, index) => <Step key={step.key} step={step} index={index} workspaceId={workspaceId} suspended={!!selected} state={viewState} setState={setViewState} onOpen={(run, _name, trigger) => { returnFocus.current = trigger; setViewState((previous) => ({ ...previous, selectedRunId: run.id })); }} />)}
        </ol>
      )}
    </section>
    </>
  );
}
