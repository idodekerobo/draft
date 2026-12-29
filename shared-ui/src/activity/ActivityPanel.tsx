"use client";

import { BackButton } from "../controls/BackButton";
import { useEffect, useRef, useState } from "react";
import { useQueryClient, useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { DataBoundary } from "../query/DataBoundary";
import { useDraftApi } from "../query/api";
import { queryKeys } from "../query/keys";
import { runHistoryQueryOptions } from "../query/options";
import { useRoutineMutations } from "../routines/useRoutineMutations";
import { toast } from "../toast";
import { ActivityList, type UpcomingRoutine } from "./ActivityList";
import { RunDetailView } from "./RunDetailView";
import { Skeleton, SkeletonRegion, SkeletonRows } from "../loading/Skeleton";

interface ActivityProps {
  workspaceId: string;
  onFixInConnections: () => void;
  onOpenRun?: (sessionId: string) => void;
  onOpenRoutine?: (routineId: string) => void;
}

const HISTORY_LABEL: Record<string, string> = { notification_done: "Marked done", notification_not_mine: "Marked not yours", notification_undone: "Put back", question_retracted: "Question retracted" };

function relativeTime(iso: string) {
  const minutes = (new Date(iso).getTime() - Date.now()) / 60_000;
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (Math.abs(minutes) < 60) return format.format(Math.round(minutes), "minute");
  if (Math.abs(minutes) < 1440) return format.format(Math.round(minutes / 60), "hour");
  return format.format(Math.round(minutes / 1440), "day");
}

function UpcomingRow({ routine, pending, disabled, removing, onCancel, buttonRef }: {
  routine: UpcomingRoutine;
  pending: boolean;
  disabled: boolean;
  removing: boolean;
  onCancel: () => void;
  buttonRef: (element: HTMLButtonElement | null) => void;
}) {
  const absoluteTime = new Date(routine.runAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return (
    <li id={`upcoming-${routine.id}`} className={`ui-activity-row ui-activity-upcoming${removing ? " ui-activity-row--removing" : ""}`}>
      <div className="ui-activity-row__text">
        <span className="ui-activity-row__meta">Once · <time dateTime={routine.runAt} title={`${absoluteTime} (${routine.timezone})`}>{relativeTime(routine.runAt)}</time> · set by {routine.setBy.type === "person" ? routine.setBy.name : routine.setBy.title}</span>
        <span className="ui-activity-row__primary">{routine.title}</span>
      </div>
      <button ref={buttonRef} type="button" className="ui-link ui-activity-row__action" disabled={disabled || removing} aria-busy={pending} aria-label={`Cancel ${routine.title}`} onClick={onCancel}>{pending ? "Cancelling…" : "Cancel"}</button>
    </li>
  );
}

function ActivityRuns({ workspaceId, mine, onFixInConnections, onOpenRun, onOpenRoutine, stepsOf, setStepsOf }: ActivityProps & { mine: boolean; stepsOf: string | null; setStepsOf: (id: string | null) => void }) {
  const api = useDraftApi();
  const client = useQueryClient();
  const options = runHistoryQueryOptions(api, workspaceId, mine);
  const { data, hasNextPage, fetchNextPage, isFetchingNextPage, isFetchNextPageError, refetch } = useSuspenseInfiniteQuery(options);
  const mutations = useRoutineMutations(workspaceId, () => {});
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [focusAfterCancel, setFocusAfterCancel] = useState<string | null>(null);
  // The run whose steps are open, and the run whose button takes focus when they close.
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const cancelButtons = useRef(new Map<string, HTMLButtonElement>());
  const upcomingHeading = useRef<HTMLHeadingElement>(null);
  const runsHeading = useRef<HTMLHeadingElement>(null);
  const upcoming = data.pages[0]?.upcoming ?? [];
  const upcomingError = data.pages[0]?.upcomingError;
  // Polling may shift a run between pages; show it once.
  const runs = [...new Map(data.pages.flatMap((page) => page.runs).map((run) => [run.id, run])).values()];
  const history = [...new Map(data.pages.flatMap((page) => page.events ?? []).map((entry) => [entry.id, entry])).values()].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

  useEffect(() => {
    if (focusAfterCancel === null) return;
    (cancelButtons.current.get(focusAfterCancel) ?? upcomingHeading.current ?? runsHeading.current)?.focus();
    setFocusAfterCancel(null);
  }, [focusAfterCancel]);

  async function cancel(routine: UpcomingRoutine) {
    setCancelling(routine.id);
    try {
      await mutations.remove.mutateAsync(routine.id);
      const nextId = upcoming[upcoming.findIndex((row) => row.id === routine.id) + 1]?.id ?? "";
      setRemoving(routine.id);
      await new Promise((resolve) => setTimeout(resolve, window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : 200));
      client.setQueryData(options.queryKey, (current: typeof data | undefined) => current && ({ ...current, pages: current.pages.map((page) => ({ ...page, upcoming: page.upcoming?.filter((row) => row.id !== routine.id) })) }));
      setFocusAfterCancel(nextId);
      toast.success("Cancelled");
      void client.invalidateQueries({ queryKey: queryKeys.runs(workspaceId) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not cancel this routine. Try again.");
    } finally {
      setCancelling(null);
      setRemoving(null);
    }
  }

  async function runAgain(id: string) {
    setRunning(id);
    try {
      const outcome = await mutations.run.mutateAsync(id);
      if (outcome.status === "started") toast.success("Started");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The run could not start. Try again.");
    } finally {
      setRunning(null);
    }
  }

  async function openCreatedOnce(id: string) {
    const cancelButton = cancelButtons.current.get(id);
    if (cancelButton) {
      cancelButton.scrollIntoView?.({ block: "nearest" });
      cancelButton.focus();
      return;
    }
    try {
      const childRuns = await api.getRoutineRuns(id);
      if (childRuns[0] && onOpenRun) onOpenRun(childRuns[0].id);
      else toast.info("This one-time routine has no runs yet.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load this routine’s runs.");
    }
  }

  if (stepsOf) {
    return <RunDetailView key={`${workspaceId}:${stepsOf}`} workspaceId={workspaceId} runId={stepsOf} onBack={() => { setReturnTo(stepsOf); setStepsOf(null); }} />;
  }

  return (
    <>
      {(upcoming.length > 0 || upcomingError) && (
        <section className="ui-activity-section" aria-labelledby="activity-upcoming-title">
          <h2 id="activity-upcoming-title" ref={upcomingHeading} tabIndex={-1} className="ui-activity-section-title">Upcoming</h2>
          {upcomingError && <p className="ui-error" role="alert">Couldn't load upcoming routines. <button className="ui-link" type="button" onClick={() => void refetch()}>Try again</button></p>}
          <ul className="ui-rows">
            {upcoming.map((routine) => <UpcomingRow key={routine.id} routine={routine} pending={cancelling === routine.id} disabled={cancelling !== null} removing={removing === routine.id} buttonRef={(element) => { if (element) cancelButtons.current.set(routine.id, element); else cancelButtons.current.delete(routine.id); }} onCancel={() => { if (!cancelling) void cancel(routine); }} />)}
          </ul>
        </section>
      )}
      {history.length > 0 && (
        <section className="ui-activity-section" aria-labelledby="activity-history-title">
          <h2 id="activity-history-title" className="ui-activity-section-title">Your history</h2>
          <ul className="ui-rows">
            {history.map((entry) => (
              <li key={entry.id} className="ui-activity-row ui-activity-history">
                <div className="ui-activity-row__text">
                  <span className="ui-activity-row__meta"><time dateTime={entry.occurredAt}>{relativeTime(entry.occurredAt)}</time> · {HISTORY_LABEL[entry.type] ?? "Updated"}</span>
                  <span className="ui-activity-row__primary">{entry.question?.question ?? entry.summary}</span>
                  {entry.type === "question_retracted" && entry.message && <span className="ui-activity-row__meta">{entry.message}</span>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="ui-activity-section" aria-labelledby="activity-runs-title">
        <h2 id="activity-runs-title" ref={runsHeading} tabIndex={-1} className="ui-activity-section-title">Runs</h2>
        <ActivityList runs={runs} onFixInConnections={onFixInConnections} onOpenRun={onOpenRun} onOpenSteps={(id) => { setReturnTo(null); setStepsOf(id); }} focusStepsFor={returnTo} onOpenRoutine={onOpenRoutine} onOpenCreatedOnce={(id) => void openCreatedOnce(id)} onRunAgain={(id) => { if (!running) void runAgain(id); }} runningRoutineId={running} />
        {hasNextPage && (
          <div className="ui-activity-more">
            <button type="button" className="ui-btn" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>{isFetchingNextPage ? "Loading…" : "Show older runs"}</button>
            {isFetchNextPageError && <p className="ui-error" role="alert">Could not load older runs. Try again.</p>}
          </div>
        )}
      </section>
    </>
  );
}

function ActivitySkeleton() {
  return (
    <SkeletonRegion label="Loading activity">
      <section className="ui-activity-section">
        <h2 className="ui-activity-section-title">Upcoming</h2>
        <SkeletonRows rows={2} lines={2} />
      </section>
      <section className="ui-activity-section">
        <h2 className="ui-activity-section-title"><Skeleton width={90} /></h2>
        <SkeletonRows rows={4} lines={2} />
      </section>
    </SkeletonRegion>
  );
}

export function ActivityPanel({ onBack, ...props }: ActivityProps & { onBack?: () => void }) {
  const [mine, setMine] = useState(false);
  const [stepsOf, setStepsOf] = useState<string | null>(null);
  const [filterRestored, setFilterRestored] = useState(false);
  const [detailRestored, setDetailRestored] = useState(false);
  const detailKey = `draft.activity.detail.${props.workspaceId}`;
  useEffect(() => { try { setMine(sessionStorage.getItem(`draft.activity.mine.${props.workspaceId}`) === "1"); } catch {} finally { setFilterRestored(true); } }, [props.workspaceId]);
  useEffect(() => { if (!filterRestored) return; try { sessionStorage.setItem(`draft.activity.mine.${props.workspaceId}`, mine ? "1" : "0"); } catch {} }, [props.workspaceId, mine, filterRestored]);
  useEffect(() => { try { setStepsOf(sessionStorage.getItem(detailKey)); } catch {} finally { setDetailRestored(true); } }, [detailKey]);
  useEffect(() => { if (!detailRestored) return; try { if (stepsOf) sessionStorage.setItem(detailKey, stepsOf); else sessionStorage.removeItem(detailKey); } catch {} }, [detailKey, stepsOf, detailRestored]);
  return (
    <>
      {!stepsOf && <>
        {onBack && <div className="ui-page__back"><BackButton onClick={onBack} label="Back to Home" /></div>}
        <h1 className="ui-page__title">Activity</h1>
        <p className="ui-page__intro">What your workspace agents have been doing.</p>
        <div className="ui-activity-filter" role="group" aria-label="Show">
          <button type="button" className="ui-activity-filter__option" aria-pressed={!mine} onClick={() => setMine(false)}>All</button>
          <button type="button" className="ui-activity-filter__option" aria-pressed={mine} onClick={() => setMine(true)}>Mine</button>
        </div>
      </>}
      <DataBoundary fallback={<ActivitySkeleton />} errorMessage="Could not load activity.">
        <ActivityRuns {...props} mine={mine} stepsOf={stepsOf} setStepsOf={setStepsOf} />
      </DataBoundary>
    </>
  );
}
