"use client";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import type { HarnessId } from "draft-core/harnesses";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { DataBoundary } from "../query/DataBoundary";
import { useDraftApi } from "../query/api";
import { routineRunsQueryOptions, routinesQueryOptions } from "../query/options";
import { toast } from "../toast";
import {
  countRoutines,
  filterRoutines,
  formatRelative,
  browserTimezone,
  formatWhen,
  zoneLabel,
  type RoutineFilter,
} from "./format";
import { CreateRoutineDialog } from "./CreateRoutineDialog";
import { RoutineDetails } from "./RoutineDetails";
import { RunStatus } from "./RoutineRuns";
import { agentLabel } from "./agent-label";
import type { CreateRoutineInput, OpenRun, Routine, RoutineAgentStatus, RoutinePatch } from "./types";
import { useRoutineMutations } from "./useRoutineMutations";
import { SkeletonRegion, SkeletonRows } from "../loading/Skeleton";

const FILTERS: Array<[RoutineFilter, string]> = [
  ["all", "All"],
  ["active", "Active"],
  ["paused", "Paused"],
];

const OUTCOME_LABEL = { changed: "Updated", no_change: "No changes", failure: "Failed", stale: "Stale" } as const;

function recentActivity(routine: Routine) {
  if (routine.agent) {
    const run = routine.agent.lastRun;
    return (
      <div className="ui-routines__when" data-label="Last run">
        {run ? (
          <>
            <RunStatus status={run.status} reason={run.skipReason} />
            <div className="ui-routines__secondary">{formatWhen(run.startedAt, browserTimezone())}</div>
            {run.status === "skipped" && run.skipReason && <div className="ui-routines__secondary ui-routines__skip-reason">{run.skipReason}</div>}
          </>
        ) : (
          <>
            <div className="ui-routines__status ui-routines__status--none">No runs yet</div>
            <div className="ui-routines__secondary">Waiting for its first run</div>
          </>
        )}
      </div>
    );
  }
  const label = routine.taskType === "synthesize_workspace" ? "Last run" : "Last check";
  if (routine.taskType === "synthesize_workspace") {
    const run = routine.lastRun;
    if (!run?.completedAt) {
      return (
        <div className="ui-routines__when" data-label={label}>
          <div className="ui-routines__status ui-routines__status--none">No result yet</div>
          <div className="ui-routines__secondary">No run recorded</div>
        </div>
      );
    }
    const failed = run.outcome === "failure" || run.status === "failed";
    const text = run.outcome ? OUTCOME_LABEL[run.outcome] : failed ? "Failed" : "Updated";
    return (
      <div className="ui-routines__when" data-label={label}>
        <div className={`ui-routines__status ${failed ? "ui-routines__status--error" : "ui-routines__status--success"}`}>{text}</div>
        <div className="ui-routines__secondary">Last ran {formatWhen(run.completedAt, browserTimezone())}</div>
      </div>
    );
  }
  return (
    <div className="ui-routines__when" data-label={label}>
      {routine.lastCheckedAt ? (
        <>
          <strong>{formatWhen(routine.lastCheckedAt, browserTimezone())}</strong>
          <div className="ui-routines__secondary">Last checked</div>
        </>
      ) : (
        <div className="ui-routines__secondary">Not checked yet</div>
      )}
    </div>
  );
}

function nextActivity(routine: Routine, onReconnect?: () => void) {
  const label = routine.taskType === "synthesize_workspace" || routine.agent ? "Next run" : "Next check";
  let heading: string;
  let detail: ReactNode;
  if (routine.needsReconnect) {
    heading = "Needs reconnect";
    detail = onReconnect ? (
      <button type="button" className="ui-routines__text-button" onClick={onReconnect}>Reconnect Slack</button>
    ) : null;
  } else if (!routine.enabled) {
    heading = "Paused";
    detail = "No upcoming activity";
  } else if (routine.agent?.onSchedule === false) {
    heading = "On trigger";
    detail = routine.agent.events?.length ? "When something happens" : "When someone presses Run now";
  } else if (!routine.nextRunAt) {
    heading = "Not scheduled";
    detail = null;
  } else {
    heading = formatRelative(routine.nextRunAt);
    detail = formatWhen(routine.nextRunAt, browserTimezone());
  }
  return (
    <div className="ui-routines__when" data-label={label}>
      <strong>{heading}</strong>
      {detail && <div className="ui-routines__secondary">{detail}</div>}
    </div>
  );
}

function RoutinesSkeleton() {
  return (
    <SkeletonRegion label="Loading routines" className="ui-routines__loading">
      <SkeletonRows rows={3} lines={2} action />
    </SkeletonRegion>
  );
}

type RenderAgentSetup = (harness: HarnessId, status: RoutineAgentStatus, refresh: () => void) => ReactNode;

function RoutinesList({ workspaceId, onReconnect, onOpenRun, renderAgentSetup, initialOpenId }: { workspaceId: string; onReconnect?: () => void; onOpenRun?: OpenRun; renderAgentSetup?: RenderAgentSetup; initialOpenId?: string }) {
  const api = useDraftApi();
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery(routinesQueryOptions(api, workspaceId));
  const { canEdit, agents, connectedProviders, gmailConnected, driveConnected, calendarConnected } = data;
  // One-time routines are not listed here; the backend leaves them out by default too.
  const routines = data.routines.filter((routine) => routine.kind !== "once");
  const stateKey = `draft.routines.${workspaceId}`;
  const readState = () => { try { return typeof window === "undefined" ? {} : JSON.parse(sessionStorage.getItem(stateKey) ?? "{}"); } catch { return {}; } };
  const [filter, setFilter] = useState<RoutineFilter>("all");
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState<string | null>(initialOpenId ?? null);
  const [restored, setRestored] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  // The control a dialog opened from, so focus can go back to it on close.
  const opener = useRef<HTMLElement | null>(null);
  const labelPrefix = useId();

  const { toggle, save, create, remove, run } = useRoutineMutations(workspaceId, (error) =>
    toast.error("Could not update the routine", { description: error.message }),
  );

  const counts = countRoutines(routines);
  const visible = filterRoutines(routines, filter, search);
  const open = routines.find((routine) => routine.id === openId) ?? null;

  useEffect(() => {
    if (restored) return;
    if (!initialOpenId) {
      const saved = readState();
      if (FILTERS.some(([value]) => value === saved.filter)) setFilter(saved.filter);
      if (typeof saved.search === "string") setSearch(saved.search);
      if (typeof saved.openId === "string" && routines.some((routine) => routine.id === saved.openId)) setOpenId(saved.openId);
    }
    setRestored(true);
  }, [stateKey, initialOpenId, routines, restored]);
  useEffect(() => {
    if (!restored) return;
    try { sessionStorage.setItem(stateKey, JSON.stringify({ filter, search, openId })); } catch {}
  }, [stateKey, filter, search, openId, restored]);

  function setPendingFor(id: string, isPending: boolean) {
    setPending((current) => {
      const next = new Set(current);
      if (isPending) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function onToggle(routine: Routine, enabled: boolean) {
    setPendingFor(routine.id, true);
    toggle.mutate(
      { id: routine.id, enabled },
      {
        onSuccess: () => toast.success(`${routine.title} ${enabled ? "resumed" : "paused"}.`),
        onSettled: () => setPendingFor(routine.id, false),
      },
    );
  }

  async function onCreate(input: CreateRoutineInput) {
    const created = await create.mutateAsync(input);
    toast.success(`${created.title} created.`);
    setCreating(false);
  }

  // Runs load while the person is still reaching for the routine, so its dialog opens filled in.
  function warmRuns(routine: Routine) {
    if (routine.agent) void queryClient.prefetchInfiniteQuery(routineRunsQueryOptions(api, workspaceId, routine.id));
  }

  async function onSave(routine: Routine, patch: RoutinePatch) {
    await save.mutateAsync({ id: routine.id, patch });
    toast.success(routine.agent || routine.builtIn ? `${routine.title} saved.` : "Schedule saved.");
    setOpenId(null);
  }

  async function onDelete(routine: Routine) {
    await remove.mutateAsync(routine.id);
    toast.success(`${routine.title} deleted.`);
    setOpenId(null);
  }

  function onRunNow(routine: Routine) {
    setPendingFor(routine.id, true);
    run.mutate(routine.id, {
      onSuccess: (outcome) => {
        if (outcome.status === "started") toast.success(`${routine.title} started.`, { description: "Its run shows in Recent activity." });
      },
      onError: (error) => toast.error(`Could not start ${routine.title}`, { description: error.message }),
      onSettled: () => setPendingFor(routine.id, false),
    });
  }

  const refreshAgents = () => void queryClient.invalidateQueries({ queryKey: routinesQueryOptions(api, workspaceId).queryKey });

  return (
    <>
      <div className="ui-routines__overview">
        <span><strong>{counts.active}</strong> active</span>
        <span><strong>{counts.paused}</strong> paused</span>
        <span className="ui-routines__zone">Times shown in each routine’s timezone</span>
      </div>

      <div className="ui-routines__tools">
        <div className="ui-routines__tabs" role="group" aria-label="Filter routines">
          {FILTERS.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {label}<span className="ui-routines__count">{counts[value]}</span>
            </button>
          ))}
        </div>
        <input
          className="ui-routines__search"
          type="search"
          placeholder="Search routines"
          aria-label="Search routines"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {canEdit && (
          <button
            type="button"
            className="ui-routines__btn ui-routines__btn--primary"
            onClick={(event) => {
              opener.current = event.currentTarget;
              setCreating(true);
            }}
          >
            New routine
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="ui-routines__empty">
          <h2>{routines.length === 0 ? "No routines yet" : "No matching routines"}</h2>
          <div className="ui-routines__secondary">
            {routines.length === 0
              ? "Your routines will appear here when your workspace is set up. Contact Draft for help."
              : "Try a different search or filter."}
          </div>
          {routines.length > 0 && (
            <button
              type="button"
              className="ui-routines__text-button"
              onClick={() => {
                setFilter("all");
                setSearch("");
              }}
            >
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="ui-routines__columns" aria-hidden="true">
            <span>Routine</span>
            <span>Schedule</span>
            <span>Enabled</span>
            <span>Recent activity</span>
            <span>Next activity</span>
            <span><span className="ui-routines__visually-hidden">Actions</span></span>
          </div>
          {visible.map((routine) => {
            const nameId = `${labelPrefix}-${routine.id}`;
            const managed = routine.editable === "toggle_only";
            const editable = routine.canEdit ?? canEdit;
            const switchLabel = `${routine.title}${routine.connectionLabel ? ` ${routine.connectionLabel}` : ""} enabled`;
            return (
              <section key={routine.id} className="ui-routines__routine" aria-labelledby={nameId}>
                <div className="ui-routines__row">
                  <div className="ui-routines__identity">
                    <button
                      type="button"
                      id={nameId}
                      className="ui-routines__link"
                      onClick={(event) => {
                        opener.current = event.currentTarget;
                        setOpenId(routine.id);
                      }}
                      onPointerEnter={() => warmRuns(routine)}
                      onFocus={() => warmRuns(routine)}
                    >
                      {routine.title}
                    </button>
                    {routine.connectionLabel && <div className="ui-routines__secondary">{routine.connectionLabel}</div>}
                    {(routine.agent || routine.builtIn) && (
                      <div className="ui-routines__secondary">
                        {agentLabel({ ...(routine.agent ?? routine.builtIn!), effort: (routine.agent ?? routine.builtIn!)?.reasoningEffort })}
                        {routine.agent?.createdByName ? ` · by ${routine.agent.createdByName}` : ""}
                      </div>
                    )}
                    {routine.madeByAgent && (routine.createdBySessionId && onOpenRun ? (
                      <button type="button" className="ui-routines__made-by ui-routines__made-by--link" aria-label={`Made by an agent: open the run that made ${routine.title}`} onClick={() => onOpenRun(routine.createdBySessionId!, routine)}>
                        Made by an agent
                      </button>
                    ) : (
                      <span className="ui-routines__made-by">Made by an agent</span>
                    ))}
                  </div>
                  <div className="ui-routines__schedule">
                    <div className="ui-routines__secondary">{routine.scheduleDescription}</div>
                    <div className="ui-routines__secondary">
                      {zoneLabel(routine.timezone)}{managed ? " · Managed by Draft" : ""}
                    </div>
                  </div>
                  <div className="ui-routines__controls">
                    <button
                      type="button"
                      role="switch"
                      className="ui-routines__switch"
                      aria-checked={routine.enabled}
                      aria-label={switchLabel}
                      disabled={!editable || routine.needsReconnect || pending.has(routine.id)}
                      onClick={() => onToggle(routine, !routine.enabled)}
                    >
                      <i />
                    </button>
                  </div>
                  {recentActivity(routine)}
                  {nextActivity(routine, onReconnect)}
                  <div className="ui-routines__actions-cell">
                    {routine.agent && editable && api.runRoutine && (
                      <button
                        type="button"
                        className="ui-routines__btn ui-routines__btn--small"
                        aria-label={`Run ${routine.title} now`}
                        disabled={pending.has(routine.id) || routine.agent.lastRun?.status === "running"}
                        onClick={() => onRunNow(routine)}
                      >
                        {pending.has(routine.id) ? "Starting…" : "Run now"}
                      </button>
                    )}
                  </div>
                </div>
              </section>
            );
          })}
        </>
      )}

      <p className="ui-routines__helper">
        Draft checks for new material on each schedule. Context updates and summaries run only when there’s something new to process.
      </p>

      {open && (
        <RoutineDetails
          key={open.id}
          workspaceId={workspaceId}
          routine={open}
          canEdit={open.canEdit ?? canEdit}
          onClose={() => setOpenId(null)}
          onSave={(patch) => onSave(open, patch)}
          onDelete={open.agent ? () => onDelete(open) : undefined}
          onOpenRun={onOpenRun}
          agents={agents}
          connectedProviders={connectedProviders}
          gmailConnected={gmailConnected} driveConnected={driveConnected} calendarConnected={calendarConnected}
          onConnect={onReconnect}
          renderAgentSetup={renderAgentSetup}
          refreshAgents={refreshAgents}
          returnFocusTo={opener}
        />
      )}

      {creating && (
        <CreateRoutineDialog
          onClose={() => setCreating(false)}
          onCreate={onCreate}
          agents={agents}
          connectedProviders={connectedProviders}
          gmailConnected={gmailConnected} driveConnected={driveConnected} calendarConnected={calendarConnected}
          onConnect={onReconnect}
          renderAgentSetup={renderAgentSetup}
          refreshAgents={refreshAgents}
          returnFocusTo={opener}
        />
      )}
    </>
  );
}

/** Loading and error states match the Routines page; the title stays on screen throughout. */
/** `initialOpenId` opens that routine's details at first, for a person who comes back from one of its runs. */
export function RoutinesPanel({ workspaceId, onReconnect, onOpenRun, renderAgentSetup, initialOpenId }: { workspaceId: string; onReconnect?: () => void; onOpenRun?: OpenRun; renderAgentSetup?: RenderAgentSetup; initialOpenId?: string }) {
  return (
    <div className="ui-routines">
      <h1 className="ui-routines__title">Routines</h1>
      <p className="ui-routines__intro">The routines that keep your company context up to date, and the agents you schedule.</p>
      <DataBoundary
        fallback={<RoutinesSkeleton />}
        errorFallback={(retry) => (
          <div className="ui-routines__banner" role="alert">
            <p>Routines couldn’t load. Please try again.</p>
            <button type="button" className="ui-routines__btn" onClick={retry}>Try again</button>
          </div>
        )}
      >
        <RoutinesList workspaceId={workspaceId} onReconnect={onReconnect} onOpenRun={onOpenRun} renderAgentSetup={renderAgentSetup} initialOpenId={initialOpenId} />
      </DataBoundary>
    </div>
  );
}
