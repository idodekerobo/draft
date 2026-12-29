import { stepPermissionsFit } from "./check-step-permissions";
import { driveWriteAllowed } from "../connections/google-drive/access";
import { CALENDAR_EVENTS_SCOPE } from "../connections/google/oauth";
import { isConfigurableBuiltIn, parseBuiltInConfig, type BuiltInRoutineConfig } from "./built-in-config";
import { captureProductEvent, type RoutineAttribution } from "../observability/product-analytics";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describeRoutineTriggers, routineProviders, type RoutineEventName, type RoutineListFilter, type RoutineWhen } from "draft-core/routines";
import { routineRunStartOf, type RoutineRunStart } from "./run-start";
import { routineVisibleTo } from "./visibility";
import { recordError } from "../errors/record-error";
import { recordRouteError } from "../errors/route-error";
import { drainEventInbox } from "../events/drain";
import { enqueueEvent } from "../events/enqueue";
import type { AgentEventRow } from "../events/types";
import { formatCursor, olderThan, type Cursor } from "../activity/service";
import { loadDisplayNames } from "../routes/session-display-names";
import { describeTaskSchedule } from "../scheduling/describe-task-schedule";
import { computeNextDueAt } from "../scheduling/next-due-at";
import {
  describeInterval,
  describeSchedule,
  parseSchedule,
  type ParsedPreset,
  type Weekday,
} from "../scheduling/presets";
import { effectiveBuiltInTools, parseAgentRoutineConfig, type AgentRoutineConfig } from "./config";
import {
  ROUTINE_TASK_TYPES,
  agentRoutineDefinition,
  providerName,
  resolveRoutine,
  type RoutineDefinition,
  type RoutineEditability,
} from "../scheduling/routine-registry";
import type { AgentRunRow, ScheduledTaskRow, SessionRow, ConnectionRow } from "../types/tables";
import type { SchedulePatch } from "./validate-patch";
import { canEditSchedules } from "./permissions";
import type { RoutineCreator } from "./creator";
import { resolveWhen, type ResolvedWhen, type WhenRefusal } from "./when";
import { loadRunResults } from "../metaharness/runs/result-line";
import { serviceClient } from "../db/client";
import { routineKind, runsOnSchedule, type RoutineKind } from "./kind";

const LIVE_CONNECTION_STATUSES = new Set(["active", "degraded"]);

export interface RoutineLastRun {
  status: AgentRunRow["status"];
  outcome: AgentRunRow["outcome"];
  completedAt: string | null;
}

export type RoutineRunStatus = "running" | "completed" | "failed" | "skipped";

export type { RoutineRunStart } from "./run-start";

export interface RoutineRun {
  id: string;
  status: RoutineRunStatus;
  startedBy: RoutineRunStart;
  startedAt: string;
  endedAt: string | null;
  result: string | null;
  /** Why a skipped run did not run, in words for people. */
  skipReason?: string | null;
}

export interface AgentRoutineInfo extends Omit<AgentRoutineConfig, "title"> {
  createdByName: string | null;
  lastRun: RoutineRun | null;
  /** Connections its triggers or access need that the workspace no longer has. Those triggers never fire. */
  missingConnections: string[];
  /** Whether the routine's owner has their own live Gmail connection. A teammate's never counts. */
  ownerGmailConnected: boolean;
  /** Whether the routine's owner has their own live Google Drive connection. */
  ownerDriveConnected: boolean;
  /** Whether the routine's owner has their own live Google Calendar connection. */
  ownerCalendarConnected: boolean;
  /** Whether the person who asked for this list owns the routine. Absent when nobody asked. */
  ownedByViewer?: boolean;
}

/** once fires one time. recurring runs on its schedule. event is started only by its triggers and Run now. */
export type { RoutineKind } from "./kind";

export interface Routine {
  id: string;
  taskType: ScheduledTaskRow["task_type"];
  title: string;
  routineDescription: string;
  scheduleDescription: string;
  preset: ParsedPreset;
  time: string | null;
  weekday: Weekday | null;
  timezone: string;
  cron: string | null;
  intervalSeconds: number | null;
  enabled: boolean;
  kind: RoutineKind;
  runAt: string | null;
  firedAt: string | null;
  createdVia: ScheduledTaskRow["created_via"];
  createdByRunId: string | null;
  /** The creating run's session, for a link to it. Null when no run made it or the run has no session. */
  createdBySessionId: string | null;
  /** Made through MCP or by a Draft run, not by a person in the app. */
  madeByAgent: boolean;
  visibility: ScheduledTaskRow["visibility"];
  editable: RoutineEditability;
  canEdit: boolean;
  connectionLabel: string | null;
  needsReconnect: boolean;
  nextRunAt: string | null;
  lastCheckedAt: string | null;
  // Synthesis only; other routines record checks, not runs.
  lastRun: RoutineLastRun | null;
  updatedByName: string | null;
  builtIn?: BuiltInRoutineConfig;
  // Agent routines only.
  agent: AgentRoutineInfo | null;
}

type ConnectionInfo = Pick<ConnectionRow, "id" | "provider" | "status">;
type RunInfo = Pick<AgentRunRow, "status" | "outcome" | "completed_at">;

export type ScheduleErrorCode = "not_found" | "forbidden" | "already_created" | "gmail_not_connected" | "drive_not_connected" | "calendar_not_connected" | WhenRefusal["code"];

export class ScheduleServiceError extends Error {
  constructor(
    readonly code: ScheduleErrorCode,
    readonly field?: string,
    message: string = code,
  ) {
    super(message);
  }
}

const CHANGE_KIND_MESSAGE = "A routine can't change between once and repeating.";
const DEFAULT_OFF_SCHEDULE = { cron: "0 9 * * *", timezone: "UTC" };

function resolveWhenOrThrow(when: RoutineWhen, now: Date): ResolvedWhen {
  const result = resolveWhen(when, now);
  if (!result.ok) throw new ScheduleServiceError(result.code, result.field, result.message);
  return result.value;
}


function parseOrCustom(task: ScheduledTaskRow) {
  if (task.schedule_kind === "cron" && task.cron_expression) {
    return parseSchedule(task.cron_expression, task.timezone);
  }
  return { preset: "custom" as const, time: null, weekday: null, timezone: task.timezone };
}

function toRoutine(
  task: ScheduledTaskRow,
  definition: RoutineDefinition,
  connection: ConnectionInfo | undefined,
  lastRun: RunInfo | null,
  updatedByName: string | null,
  canEdit: boolean,
  agent: AgentRoutineInfo | null = null,
): Routine {
  const parsed = parseOrCustom(task);
  const needsReconnect =
    task.connection_id !== null && !LIVE_CONNECTION_STATUSES.has(connection?.status ?? "");

  return {
    id: task.id,
    taskType: task.task_type,
    title: definition.title,
    routineDescription: definition.routineDescription,
    scheduleDescription: describeTaskSchedule(task),
    preset: parsed.preset,
    time: parsed.time,
    weekday: parsed.weekday,
    timezone: task.timezone,
    cron: task.schedule_kind === "cron" ? task.cron_expression : null,
    intervalSeconds: task.schedule_kind === "interval" ? task.interval_seconds : null,
    enabled: task.enabled,
    kind: routineKind(task),
    runAt: task.run_at ?? null,
    firedAt: task.fired_at ?? null,
    createdVia: task.created_via,
    createdByRunId: task.created_by_run_id ?? null,
    createdBySessionId: null,
    madeByAgent: task.created_via === "mcp" || task.created_via === "run",
    visibility: task.visibility,
    editable: definition.editable,
    canEdit,
    connectionLabel: connection ? providerName(connection.provider) : null,
    needsReconnect,
    nextRunAt: task.enabled ? task.next_due_at : null,
    lastCheckedAt: task.last_enqueued_at,
    lastRun: lastRun
      ? {
          status: lastRun.status,
          outcome: lastRun.outcome,
          completedAt: lastRun.completed_at,
        }
      : null,
    updatedByName,
    agent,
    ...(isConfigurableBuiltIn(task.task_type) ? { builtIn: parseBuiltInConfig(task.task_type, task.config_json) } : {}),
  };
}

const RUN_COLUMNS = "id, status, end_reason, started_at, ended_at, scheduled_task_id, idempotency_key";

type RunRow = Pick<SessionRow, "id" | "status" | "end_reason" | "started_at" | "ended_at" | "idempotency_key"> & { scheduled_task_id: string };

function toRoutineRun(row: RunRow): RoutineRun {
  const status: RoutineRunStatus =
    row.status !== "ended" ? "running" : row.end_reason === "completed" ? "completed" : row.end_reason === "skipped" ? "skipped" : "failed";
  return { id: row.id, status, startedBy: routineRunStartOf(row), startedAt: row.started_at, endedAt: row.ended_at, result: null };
}

/** Adds the note each skipped run ended with, which says why it was skipped. */
async function withSkipReasons(workspaceId: string, runs: RoutineRun[]): Promise<RoutineRun[]> {
  const skipped = runs.filter((run) => run.status === "skipped").map((run) => run.id);
  if (skipped.length === 0) return runs;
  const { data, error } = await serviceClient
    .from("session_events")
    .select("session_id, payload")
    .eq("workspace_id", workspaceId)
    .eq("source_id", "routine:failed")
    .in("session_id", skipped);
  if (error) {
    recordRouteError({ workspaceId, errorCode: "schedules_skip_reasons_failed", error });
    return runs;
  }
  const notes = new Map(((data ?? []) as Array<{ session_id: string; payload: { text?: unknown } }>).map((row) => [row.session_id, typeof row.payload?.text === "string" ? row.payload.text : null]));
  return runs.map((run) => (run.status === "skipped" ? { ...run, skipReason: notes.get(run.id) ?? null } : run));
}

async function loadTasks(workspaceId: string): Promise<ScheduledTaskRow[]> {
  const { data, error } = await serviceClient
    .from("scheduled_tasks")
    .select("*")
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null)
    .in("task_type", ROUTINE_TASK_TYPES)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data ?? []) as ScheduledTaskRow[];
}

async function loadConnections(workspaceId: string, ids: string[], client: SupabaseClient = serviceClient): Promise<Map<string, ConnectionInfo>> {
  if (ids.length === 0) return new Map();
  const { data, error } = await client
    .from("connections")
    .select("id, provider, status")
    .eq("workspace_id", workspaceId)
    .in("id", ids);
  if (error) throw error;
  return new Map(((data ?? []) as ConnectionInfo[]).map((row) => [row.id, row]));
}

// A failed lookup only hides the result; the rest of the list still loads.
async function loadLastSynthesisRun(workspaceId: string): Promise<RunInfo | null> {
  const { data, error } = await serviceClient
    .from("agent_runs")
    .select("status, outcome, completed_at")
    .eq("kind", "synthesis")
    .eq("workspace_id", workspaceId)
    .in("status", ["succeeded", "failed"])
    .order("completed_at", { ascending: false })
    .limit(1);
  if (error) {
    recordRouteError({ workspaceId, errorCode: "schedules_last_run_failed", error });
    return null;
  }
  return ((data ?? []) as RunInfo[])[0] ?? null;
}

async function loadUserNames(workspaceId: string, userIds: string[]): Promise<Map<string, string>> {
  const lookup = await loadDisplayNames(serviceClient, userIds, []);
  if (!lookup.ok) {
    recordRouteError({ workspaceId, errorCode: "schedules_editor_names_failed", error: lookup.detail });
    return new Map();
  }
  return lookup.users;
}

// A failed lookup only hides the last run; the rest of the list still loads.
async function loadLastAgentRuns(workspaceId: string, taskIds: string[]): Promise<Map<string, RoutineRun>> {
  // One small query per routine: a busy routine cannot crowd another out of a shared page.
  const rows = await Promise.all(
    taskIds.map(async (taskId) => {
      const { data, error } = await serviceClient
        .from("sessions")
        .select(RUN_COLUMNS)
        .eq("workspace_id", workspaceId)
        .eq("scheduled_task_id", taskId)
        .order("started_at", { ascending: false })
        .limit(1);
      if (error) {
        recordRouteError({ workspaceId, errorCode: "schedules_last_agent_run_failed", error });
        return null;
      }
      return ((data ?? []) as RunRow[])[0] ?? null;
    }),
  );
  const present = rows.filter((row): row is RunRow => row !== null);
  const runs = await withSkipReasons(workspaceId, present.map(toRoutineRun));
  return new Map(present.map((row, index) => [row.scheduled_task_id, runs[index]!] as const));
}

/** Session ids of the runs that made routines. A failed read is recorded and leaves the labels unlinked. */
async function loadCreatorSessions(workspaceId: string, runIds: string[]): Promise<Map<string, string>> {
  if (runIds.length === 0) return new Map();
  const { data, error } = await serviceClient.from("agent_runs").select("id, session_id").eq("workspace_id", workspaceId).in("id", runIds);
  if (error) {
    await recordError({ workspaceId, operation: "read", code: "routine_creator_sessions_failed", message: "Loading the sessions of the runs that made routines failed", error });
    return new Map();
  }
  return new Map(((data ?? []) as Array<{ id: string; session_id: string | null }>).flatMap((row) => (row.session_id ? [[row.id, row.session_id] as [string, string]] : [])));
}

/** Which of these users have their own live connection to the provider. A failed lookup counts as none. */
async function loadOwnerProviders(workspaceId: string, userIds: string[], provider: "gmail" | "google_drive" | "google_calendar"): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const { data, error } = await serviceClient
    .from("connections")
    .select("connected_by_user_id, config_json")
    .eq("workspace_id", workspaceId)
    .eq("provider", provider)
    .in("connected_by_user_id", userIds)
    .in("status", ["active", "degraded"]);
  if (error) {
    await recordError({ workspaceId, operation: "read", code: "routine_owner_connection_lookup_failed", message: `Loading which routine owners have ${provider} failed`, error });
    return new Set();
  }
  return new Set(((data ?? []) as Array<{ connected_by_user_id: string | null; config_json?: { scopes?: string[] } }>).flatMap((row) => (row.connected_by_user_id && (provider === "gmail" || (provider === "google_drive" ? driveWriteAllowed(row.config_json?.scopes) : !row.config_json?.scopes || row.config_json.scopes.includes(CALENDAR_EVENTS_SCOPE))) ? [row.connected_by_user_id] : [])));
}

/** Turning on Gmail needs the owner's own connection. A routine that already has it keeps working if Gmail drops. */
async function assertOwnerGmail(workspaceId: string, ownerId: string | null, turningOn: boolean): Promise<void> {
  if (!turningOn) return;
  if (ownerId && (await loadOwnerProviders(workspaceId, [ownerId], "gmail")).has(ownerId)) return;
  throw new ScheduleServiceError("gmail_not_connected", "canReadGmail", "Gmail is not connected for the routine's owner. The owner connects Google on the Connections page.");
}

/** Turning on Drive edits needs the owner's own connection. A routine that already has it keeps working if Drive drops. */
export async function assertOwnerDrive(workspaceId: string, ownerId: string | null, turningOn: boolean): Promise<void> {
  if (!turningOn) return;
  if (ownerId && (await loadOwnerProviders(workspaceId, [ownerId], "google_drive")).has(ownerId)) return;
  throw new ScheduleServiceError("drive_not_connected", "canEditDrive", "Google Drive is not connected for the routine's owner. The owner connects Google on the Connections page.");
}

/** Turning on Calendar needs the owner's own connection. A routine that already has it keeps working if Calendar drops. */
async function assertOwnerCalendar(workspaceId: string, ownerId: string | null, turningOn: boolean): Promise<void> {
  if (!turningOn) return;
  if (ownerId && (await loadOwnerProviders(workspaceId, [ownerId], "google_calendar")).has(ownerId)) return;
  throw new ScheduleServiceError("calendar_not_connected", "canUseCalendar", "Google Calendar is not connected for the routine's owner. The owner connects Google on the Connections page.");
}

/** Which Google abilities a new routine gets by default: each one the owner has connected. */
async function googleDefaults(workspaceId: string, userId: string | null): Promise<{ gmail: boolean; drive: boolean; calendar: boolean }> {
  if (!userId) return { gmail: false, drive: false, calendar: false };
  const owned = await Promise.all((["gmail", "google_drive", "google_calendar"] as const).map(async (provider) => (await loadOwnerProviders(workspaceId, [userId], provider)).has(userId)));
  return { gmail: owned[0]!, drive: owned[1]!, calendar: owned[2]! };
}

/** Whether the person has their own live Google Calendar connection. */
export async function ownerHasCalendar(workspaceId: string, userId: string | null): Promise<boolean> {
  return !!userId && (await loadOwnerProviders(workspaceId, [userId], "google_calendar")).has(userId);
}

/** Whether the person has their own live Google Drive connection. */
export async function ownerHasDrive(workspaceId: string, userId: string | null): Promise<boolean> {
  return !!userId && (await loadOwnerProviders(workspaceId, [userId], "google_drive")).has(userId);
}

async function buildRoutines(
  workspaceId: string,
  tasks: ScheduledTaskRow[],
  knownConnections?: Map<string, ConnectionInfo>,
  viewerId?: string,
): Promise<Routine[]> {
  const canEdit = viewerId ? await canEditSchedules(workspaceId, viewerId) : false;
  const connectionIds = tasks.flatMap((task) => (task.connection_id ? [task.connection_id] : []));
  const editorIds = [
    ...new Set(tasks.flatMap((task) => [task.updated_by_user_id, task.created_by_user_id].filter((id): id is string => id !== null))),
  ];
  const agentTaskIds = tasks.filter((task) => task.task_type === "agent_routine").map((task) => task.id);
  const hasSynthesis = tasks.some((task) => task.task_type === "synthesize_workspace");

  const creatorRunIds = [...new Set(tasks.flatMap((task) => (task.created_by_run_id ? [task.created_by_run_id] : [])))];
  const gmailOwnerIds = [...new Set(tasks.flatMap((task) => (task.task_type === "agent_routine" && task.created_by_user_id ? [task.created_by_user_id] : [])))];
  const [connections, lastRun, names, lastAgentRuns, connectedProviders, creatorSessions, gmailOwners, driveOwners, calendarOwners] = await Promise.all([
    knownConnections ?? loadConnections(workspaceId, connectionIds),
    hasSynthesis ? loadLastSynthesisRun(workspaceId) : Promise.resolve(null),
    loadUserNames(workspaceId, editorIds),
    loadLastAgentRuns(workspaceId, agentTaskIds),
    agentTaskIds.length ? listConnectedProviders(workspaceId) : Promise.resolve([]),
    loadCreatorSessions(workspaceId, creatorRunIds),
    loadOwnerProviders(workspaceId, gmailOwnerIds, "gmail"),
    loadOwnerProviders(workspaceId, gmailOwnerIds, "google_drive"),
    loadOwnerProviders(workspaceId, gmailOwnerIds, "google_calendar"),
  ]);

  return tasks.flatMap((task): Routine[] => {
    if (task.task_type === "agent_routine") {
      const config = parseAgentRoutineConfig(task.config_json);
      if (!config) {
        console.warn(`Skipping scheduled task ${task.id}: invalid agent routine config`);
        return [];
      }
      const { title: _title, ...agentConfig } = config;
      // Gmail is personal: a routine reads its owner's mailbox, so only the owner's connection counts.
      const ownerHasGmail = !!task.created_by_user_id && gmailOwners.has(task.created_by_user_id);
      const ownerHasDriveConnection = !!task.created_by_user_id && driveOwners.has(task.created_by_user_id);
      const ownerHasCalendarConnection = !!task.created_by_user_id && calendarOwners.has(task.created_by_user_id);
      const agent: AgentRoutineInfo = {
        ...agentConfig,
        builtInTools: effectiveBuiltInTools(config),
        createdByName: task.created_by_user_id ? (names.get(task.created_by_user_id) ?? null) : null,
        lastRun: lastAgentRuns.get(task.id) ?? null,
        missingConnections: [
          ...routineProviders(config).filter((provider) => !connectedProviders.includes(provider)),
          ...(config.canReadGmail && !ownerHasGmail ? ["gmail"] : []),
          ...(config.canEditDrive && !ownerHasDriveConnection ? ["google_drive"] : []),
          ...(config.canUseCalendar && !ownerHasCalendarConnection ? ["google_calendar"] : []),
        ],
        ownerGmailConnected: ownerHasGmail,
        ownerDriveConnected: ownerHasDriveConnection,
        ownerCalendarConnected: ownerHasCalendarConnection,
        ...(viewerId !== undefined ? { ownedByViewer: task.created_by_user_id === viewerId } : {}),
      };
      const routine = toRoutine(
        task,
        agentRoutineDefinition(config.title),
        undefined,
        null,
        task.updated_by_user_id ? (names.get(task.updated_by_user_id) ?? null) : null,
        canEdit,
        agent,
      );
      const linked = { ...routine, createdBySessionId: task.created_by_run_id ? (creatorSessions.get(task.created_by_run_id) ?? null) : null };
      return [config.onSchedule === false ? { ...linked, scheduleDescription: describeRoutineTriggers(config.events ?? []) } : linked];
    }
    const connection = task.connection_id ? connections.get(task.connection_id) : undefined;
    const definition = resolveRoutine(task.task_type, connection?.provider ?? null);
    if (!definition) {
      console.warn(
        `Skipping scheduled task ${task.id}: no routine for ${task.task_type} with provider ${connection?.provider ?? "none"}`,
      );
      return [];
    }
    return [
      toRoutine(
        task,
        definition,
        connection,
        task.task_type === "synthesize_workspace" ? lastRun : null,
        task.updated_by_user_id ? (names.get(task.updated_by_user_id) ?? null) : null,
        canEdit,
      ),
    ];
  });
}

/** Private routines are visible only to their creator. One-time routines are listed only when asked for by kind. */
function matchesFilter(task: ScheduledTaskRow, callerId: string | undefined, filter: RoutineListFilter): boolean {
  if (task.visibility === "private" && task.created_by_user_id !== callerId) return false;
  const kind = routineKind(task);
  // One-shots are hidden by default, but asking for one by id finds it.
  if (filter.kind !== undefined ? kind !== filter.kind : kind === "once" && filter.taskId === undefined) return false;
  if (filter.status === "upcoming" && task.fired_at != null) return false;
  if (filter.status === "fired" && task.fired_at == null) return false;
  if (filter.createdBy === "me" && task.created_by_user_id !== callerId) return false;
  if (filter.taskId !== undefined && task.id !== filter.taskId) return false;
  return true;
}

export async function listRoutines(workspaceId: string, callerId?: string, filter: RoutineListFilter = {}): Promise<Routine[]> {
  const tasks = (await loadTasks(workspaceId)).filter((task) => matchesFilter(task, callerId, filter));
  return buildRoutines(workspaceId, tasks, undefined, callerId);
}

export interface RoutineTask {
  task: ScheduledTaskRow;
  definition: RoutineDefinition;
  connection: ConnectionInfo | undefined;
}

export { routineVisibleTo } from "./visibility";

/** Pass viewerId to hide another person's private routine, as if it did not exist. */
export async function getRoutineTask(workspaceId: string, taskId: string, client: SupabaseClient = serviceClient, viewerId?: string | null): Promise<RoutineTask | null> {
  const { data, error } = await client
    .from("scheduled_tasks")
    .select("*")
    .eq("id", taskId)
    .eq("workspace_id", workspaceId)
    .is("deleted_at", null)
    .in("task_type", ROUTINE_TASK_TYPES)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const task = data as ScheduledTaskRow;
  if (viewerId !== undefined && !routineVisibleTo(task, viewerId)) return null;

  const connection = task.connection_id
    ? (await loadConnections(workspaceId, [task.connection_id], client)).get(task.connection_id)
    : undefined;
  if (task.task_type === "agent_routine") {
    const config = parseAgentRoutineConfig(task.config_json);
    return config ? { task, definition: agentRoutineDefinition(config.title), connection } : null;
  }
  const definition = resolveRoutine(task.task_type, connection?.provider ?? null);
  return definition ? { task, definition, connection } : null;
}

/** Providers the workspace has a live connection to. The routine form offers triggers and abilities from these. */
export async function listConnectedProviders(workspaceId: string): Promise<string[]> {
  const { data, error } = await serviceClient.from("connections").select("provider, status").eq("workspace_id", workspaceId);
  if (error) throw error;
  const rows = (data ?? []) as Array<{ provider: string; status: string }>;
  // A pending connection has its credentials; Fireflies and Granola stay pending until their first webhook.
  return [...new Set(rows.filter((row) => LIVE_CONNECTION_STATUSES.has(row.status) || row.status === "pending").map((row) => row.provider))].sort();
}


// A parse failure here means the stored schedule is bad (the patch itself was validated).
function safeNextDueAt(task: ScheduledTaskRow, now: Date): string | null {
  try {
    return computeNextDueAt(task, now)?.toISOString() ?? null;
  } catch (error) {
    recordRouteError({
      workspaceId: task.workspace_id,
      scheduledTaskId: task.id,
      operation: "scheduling",
      errorCode: "schedules_invalid_stored_cron",
      error,
    });
    throw new ScheduleServiceError("invalid_schedule");
  }
}

export async function updateRoutine(
  { task, connection }: RoutineTask,
  patch: SchedulePatch,
  userId: string,
  now: Date = new Date(),
  attribution: RoutineAttribution = {},
): Promise<Routine> {
  if (!(await canEditSchedules(task.workspace_id, userId))) throw new ScheduleServiceError("forbidden");
  const wasReadingGmail = parseAgentRoutineConfig(task.config_json)?.canReadGmail === true;
  await assertOwnerGmail(task.workspace_id, task.created_by_user_id, patch.agent?.canReadGmail === true && !wasReadingGmail);
  const wasEditingDrive = parseAgentRoutineConfig(task.config_json)?.canEditDrive === true;
  await assertOwnerDrive(task.workspace_id, task.created_by_user_id, patch.agent?.canEditDrive === true && !wasEditingDrive);
  const wasUsingCalendar = parseAgentRoutineConfig(task.config_json)?.canUseCalendar === true;
  await assertOwnerCalendar(task.workspace_id, task.created_by_user_id, patch.agent?.canUseCalendar === true && !wasUsingCalendar);
  const changes: Partial<ScheduledTaskRow> = {};
  if (patch.enabled !== undefined) changes.enabled = patch.enabled;
  if (patch.agent) changes.config_json = { ...patch.agent };
  if (patch.builtIn) changes.config_json = { ...task.config_json, ...patch.builtIn, reasoningEffort: patch.builtIn.reasoningEffort ?? null };

  const resolved = patch.when ? resolveWhenOrThrow(patch.when, now) : null;
  if (resolved?.kind === "once") {
    if (task.schedule_kind !== "once") throw new ScheduleServiceError("invalid_schedule", "when", CHANGE_KIND_MESSAGE);
    const enabled = patch.enabled ?? true;
    const runAt = resolved.runAt.toISOString();
    changes.enabled = enabled;
    changes.run_at = runAt;
    changes.fired_at = null;
    changes.next_due_at = enabled ? runAt : null;
  }
  if (!resolved && patch.enabled === true && task.schedule_kind === "once" && task.fired_at) {
    throw new ScheduleServiceError("invalid_schedule", "when", "This one-time routine already ran. Give it a new time to run it again.");
  }
  if (resolved?.kind === "rule") {
    if (task.schedule_kind === "once") throw new ScheduleServiceError("invalid_schedule", "when", CHANGE_KIND_MESSAGE);
    const { schedule, events } = resolved;
    if (schedule) {
      changes.schedule_kind = "cron";
      changes.cron_expression = schedule.cron;
      changes.interval_seconds = null;
      changes.timezone = schedule.timezone;
    }
    if (task.task_type === "agent_routine" && (schedule !== undefined || events !== undefined)) {
      const config: Record<string, unknown> = { ...(changes.config_json ?? task.config_json) };
      if (schedule === null) config.onSchedule = false;
      if (schedule) delete config.onSchedule;
      if (events !== undefined) config.events = events;
      changes.config_json = config;
    }
  }

  const next = { ...task, ...changes };
  const resumes = patch.enabled === true && !task.enabled;
  const scheduleTurnedOn = runsOnSchedule(next) && !runsOnSchedule(task);
  const scheduleSet = resolved?.kind === "rule" && resolved.schedule !== undefined;
  if (!runsOnSchedule(next)) changes.next_due_at = null;
  else if (next.enabled && (scheduleSet || resumes || scheduleTurnedOn)) changes.next_due_at = safeNextDueAt(next, now);

  const { data, error } = await serviceClient
    .from("scheduled_tasks")
    .update({ ...changes, updated_by_user_id: userId })
    .eq("id", task.id)
    .eq("workspace_id", task.workspace_id)
    .select("*")
    .maybeSingle();
  if (error) {
    await recordError({
      workspaceId: task.workspace_id,
      scheduledTaskId: task.id,
      operation: "commit",
      code: "routine_update_failed",
      message: "Updating a routine failed",
      detail: { fields: Object.keys(changes) },
      error,
    });
    throw error;
  }
  if (!data) throw new ScheduleServiceError("not_found");

  console.log(
    JSON.stringify({
      event: "schedule_updated",
      workspaceId: task.workspace_id,
      taskId: task.id,
      userId,
      before: pickLogged(task),
      after: pickLogged(next),
    }),
  );

  await captureProductEvent(serviceClient, "routine_updated", {
    userId, workspaceId: task.workspace_id, key: `${task.id}:${(data as ScheduledTaskRow).updated_at}`,
    properties: { routine_id: task.id, source: attribution.via, task_type: task.task_type },
  });
  const known = new Map(connection ? [[connection.id, connection]] : []);
  const [routine] = await buildRoutines(task.workspace_id, [data as ScheduledTaskRow], known, userId);
  return routine!;
}

/** Hides the routine and stops its runs. The row stays, because its past runs point at it. */
export async function deleteRoutine({ task }: RoutineTask, userId: string, now: Date = new Date(), attribution: RoutineAttribution = {}): Promise<void> {
  if (!(await canEditSchedules(task.workspace_id, userId))) throw new ScheduleServiceError("forbidden");
  const { data, error } = await serviceClient
    .from("scheduled_tasks")
    .update({ deleted_at: now.toISOString(), enabled: false, updated_by_user_id: userId })
    .eq("id", task.id)
    .eq("workspace_id", task.workspace_id)
    .is("deleted_at", null)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new ScheduleServiceError("not_found");

  await captureProductEvent(serviceClient, "routine_deleted", {
    userId, workspaceId: task.workspace_id, key: `${task.id}:${now.toISOString()}`,
    properties: { routine_id: task.id, source: attribution.via, task_type: task.task_type },
  });
  console.log(JSON.stringify({ event: "schedule_deleted", workspaceId: task.workspace_id, taskId: task.id, userId }));
}

/** `queued` means the run starts when the run in progress ends, or when the inbox next drains. */
export type RunNowOutcome =
  | { status: "started"; runId: string; sessionId: string }
  | { status: "queued" }
  | { status: "failed"; code: string };

export interface RunNowDeps {
  client?: SupabaseClient;
  enqueue?: typeof enqueueEvent;
  drain?: () => Promise<void>;
  attribution?: RoutineAttribution;
  /** The caller's id for this start. A repeat reports on the run it asked for, and starts again only if that one could not start. */
  requestId?: string;
}

interface RunNowScope {
  client: SupabaseClient;
  workspaceId: string;
  taskId: string;
}

type RunNowEvent = Pick<AgentEventRow, "status" | "claimed_by_run_id" | "failure_code">;
const COULD_NOT_START = new Set<AgentEventRow["status"]>(["skipped", "failed", "dead"]);
const MAX_START_ATTEMPTS = 20;

/**
 * Stores the start under a key made from the caller's requestId. After a start that failed, the next key comes from the
 * failed event, so two repeats at the same time still make one run.
 */
async function enqueueStart(client: SupabaseClient, enqueue: (dedupeKey: string) => ReturnType<typeof enqueueEvent>, workspaceId: string, taskId: string, requestId: string): Promise<{ id: string | null; isNew: boolean }> {
  let key = `${taskId}:manual:${requestId}`;
  for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt++) {
    const { id } = await enqueue(key);
    if (id) return { id, isNew: true };
    const { data, error } = await client.from("agent_event_inbox").select("id, status").eq("workspace_id", workspaceId).eq("dedupe_key", key).maybeSingle();
    if (error) throw error;
    const earlier = data as Pick<AgentEventRow, "id" | "status"> | null;
    if (!earlier) return { id: null, isNew: false };
    if (!COULD_NOT_START.has(earlier.status)) return { id: earlier.id, isNew: false };
    key = `${taskId}:manual:${requestId}:${earlier.id}`;
  }
  return { id: null, isNew: false };
}

type RunNowDetails = { error?: unknown; detail?: Record<string, unknown>; agentRunId?: string };

async function recordRunNow(scope: RunNowScope, code: string, message: string, details: RunNowDetails = {}): Promise<void> {
  await recordError({ client: scope.client, workspaceId: scope.workspaceId, scheduledTaskId: scope.taskId, operation: "scheduling", code, message, ...details });
}

/** Records a failure this call found and reports it. A dispatch that failed has its own error row and is not passed here. */
async function failRunNow(scope: RunNowScope, code: string, message: string, details: RunNowDetails = {}): Promise<RunNowOutcome> {
  await recordRunNow(scope, code, message, details);
  return { status: "failed", code };
}

/**
 * Puts one manual event in the inbox and drains it. The event then says whether the run started or waits
 * behind a run in progress. A failed drain is recorded, and the event still says where the run stands.
 */
export async function runRoutineNow(workspaceId: string, taskId: string, userId: string, deps: RunNowDeps = {}): Promise<RunNowOutcome> {
  const client = deps.client ?? serviceClient;
  const routine = await getRoutineTask(workspaceId, taskId, client, userId);
  if (!routine || routine.task.task_type !== "agent_routine") throw new ScheduleServiceError("not_found");
  if (!(await canEditSchedules(workspaceId, userId))) throw new ScheduleServiceError("forbidden");
  const scope: RunNowScope = { client, workspaceId, taskId };

  // The drain below runs the event, so the enqueue must not start a drain of its own.
  const enqueue = (dedupeKey: string) => (deps.enqueue ?? enqueueEvent)(
    client,
    {
      workspaceId,
      scheduledTaskId: taskId,
      origin: "manual",
      eventName: "manual",
      dedupeKey,
      concurrencyKey: taskId,
      payload: { type: "manual", requestedBy: userId },
    },
    { drain: async () => {} },
  );
  let eventId: string | null = null;
  let isNew = true;
  try {
    ({ id: eventId, isNew } = await enqueueStart(client, enqueue, workspaceId, taskId, deps.requestId ?? randomUUID()));
  } catch (error) {
    return failRunNow(scope, "event_enqueue_failed", "Storing the run request failed", { error });
  }
  if (!eventId) return failRunNow(scope, "event_enqueue_failed", "The run request was not stored", { detail: { duplicate: true } });

  if (isNew) await captureProductEvent(client, "routine_run_requested", {
    userId, workspaceId, key: eventId,
    properties: { routine_id: taskId, start_reason: "manual", source: deps.attribution?.via },
  });
  try {
    await (deps.drain ?? (() => drainEventInbox()))();
  } catch (error) {
    await recordRunNow(scope, "event_drain_failed", "Draining the event inbox failed during Run now", { error, detail: { event_id: eventId } });
  }

  const { data, error } = await client.from("agent_event_inbox").select("status, claimed_by_run_id, failure_code").eq("id", eventId).maybeSingle();
  const event = data as RunNowEvent | null;
  if (error || !event) return failRunNow(scope, "event_read_failed", "Reading the run request back failed", { error, detail: { event_id: eventId } });

  if (event.status === "pending" || event.status === "claimed") return { status: "queued" };
  if (event.status === "done") {
    const runId = event.claimed_by_run_id;
    if (!runId) return { status: "queued" };
    const { data: run, error: runError } = await client.from("agent_runs").select("session_id").eq("id", runId).eq("workspace_id", workspaceId).maybeSingle();
    const sessionId = (run as Pick<AgentRunRow, "session_id"> | null)?.session_id;
    if (runError || !sessionId) return failRunNow(scope, "run_lookup_failed", "Reading the started run failed", { error: runError, agentRunId: runId, detail: { event_id: eventId } });
    return { status: "started", runId, sessionId };
  }
  return { status: "failed", code: event.failure_code ?? "run_failed" };
}

function pickLogged(task: ScheduledTaskRow) {
  return {
    enabled: task.enabled,
    cron: task.cron_expression,
    timezone: task.timezone,
  };
}

const RUN_HISTORY_LIMIT = 50;

/**
 * One routine's runs, newest first, a page at a time; or, with `sessionId`, just that run, however old. Null when the
 * routine does not exist in this workspace.
 */
export async function listRoutineRuns(
  workspaceId: string,
  taskId: string,
  options: { before?: Cursor | null; sessionId?: string; viewerId?: string | null } = {},
): Promise<{ runs: RoutineRun[]; nextCursor: string | null } | null> {
  const { data: task, error: taskError } = await serviceClient
    .from("scheduled_tasks")
    .select("id, visibility, created_by_user_id")
    .eq("id", taskId)
    .eq("workspace_id", workspaceId)
    .eq("task_type", "agent_routine")
    .is("deleted_at", null)
    .maybeSingle();
  if (taskError) throw taskError;
  if (!task) return null;
  if (options.viewerId !== undefined && !routineVisibleTo(task as Pick<ScheduledTaskRow, "visibility" | "created_by_user_id">, options.viewerId)) return null;

  let query = serviceClient.from("sessions").select(RUN_COLUMNS).eq("workspace_id", workspaceId).eq("scheduled_task_id", taskId);
  if (options.sessionId) query = query.eq("id", options.sessionId);
  else if (options.before) query = query.or(olderThan("started_at", options.before));
  const { data, error } = await query
    .order("started_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(RUN_HISTORY_LIMIT);
  if (error) throw error;
  const rows = (data ?? []) as RunRow[];
  const { data: runs, error: runsError } = await serviceClient.from("agent_runs").select("id, session_id, summary").eq("workspace_id", workspaceId).in("session_id", rows.map((row) => row.id));
  if (runsError) throw runsError;
  const runRows = (runs ?? []) as Array<{ id: string; session_id: string; summary: string | null }>;
  const results = await loadRunResults(serviceClient, workspaceId, runRows.map(({ id, summary }) => ({ id, summary })));
  const runBySession = new Map(runRows.map((run) => [run.session_id, run.id]));
  const last = rows[rows.length - 1];
  return {
    runs: await withSkipReasons(workspaceId, rows.map((row) => ({ ...toRoutineRun(row), result: results.get(runBySession.get(row.id) ?? "") ?? null }))),
    nextCursor: !options.sessionId && rows.length === RUN_HISTORY_LIMIT && last ? formatCursor(last.started_at, last.id) : null,
  };
}

const UNIQUE_VIOLATION = "23505";

/** The routine a repeated create already made. Refuses when it was deleted, or when it is not what this request asks for. */
async function routineMadeBefore(workspaceId: string, userId: string, taskKey: string, wanted: { config: AgentRoutineConfig; when: RoutineWhen; timing: Record<string, unknown> }): Promise<Routine> {
  const { data, error } = await serviceClient.from("scheduled_tasks").select("*").eq("workspace_id", workspaceId).eq("task_type", "agent_routine").eq("task_key", taskKey).maybeSingle();
  if (error) throw error;
  const made = data as ScheduledTaskRow | null;
  // "in 2 hours" names a later time on every try, so only an exact time is compared.
  const isSameTime = !("at" in wanted.when) || Date.parse(made?.run_at ?? "") === Date.parse(String(wanted.timing.run_at));
  const isSame = made && isSameTime && !made.deleted_at && made.created_by_user_id === userId
    && made.schedule_kind === wanted.timing.schedule_kind && made.cron_expression === wanted.timing.cron_expression && made.timezone === wanted.timing.timezone
    && isDeepStrictEqual(made.config_json, JSON.parse(JSON.stringify(wanted.config)));
  if (!isSame) throw new ScheduleServiceError("already_created", undefined, "This routine was already created. Open it to change it.");
  const [routine] = await buildRoutines(workspaceId, [made], undefined, userId);
  return routine!;
}

/**
 * A once keeps its one time. A rule keeps its schedule, or the default one while the schedule is off, so turning
 * it back on is one edit. A repeat with the same requestId returns the routine the first call made.
 */
export async function createAgentRoutine(
  workspaceId: string,
  creator: RoutineCreator,
  input: { config: AgentRoutineConfig; when: RoutineWhen; enabled?: boolean; requestId?: string },
  now: Date = new Date(),
): Promise<Routine> {
  if (!(await canEditSchedules(workspaceId, creator.userId))) throw new ScheduleServiceError("forbidden");
  // A routine a person creates gets each Google ability its owner has connected, unless it says otherwise. A saved routine without the field stays off.
  const byPerson = creator.via !== "run" && creator.via !== "system";
  const defaults = byPerson && [input.config.canReadGmail, input.config.canEditDrive, input.config.canUseCalendar].includes(undefined) ? await googleDefaults(workspaceId, creator.userId) : null;
  const config = defaults ? {
    ...input.config,
    ...(input.config.canReadGmail === undefined && defaults.gmail ? { canReadGmail: true } : {}),
    ...(input.config.canEditDrive === undefined && defaults.drive ? { canEditDrive: true } : {}),
    ...(input.config.canUseCalendar === undefined && defaults.calendar ? { canUseCalendar: true } : {}),
  } : input.config;
  await assertOwnerGmail(workspaceId, creator.userId, config.canReadGmail === true);
  await assertOwnerDrive(workspaceId, creator.userId, config.canEditDrive === true);
  await assertOwnerCalendar(workspaceId, creator.userId, config.canUseCalendar === true);
  if (!stepPermissionsFit(config)) throw new ScheduleServiceError("drive_not_connected", "canEditDrive", "A step asks for access the routine does not have. Turn on the matching Google ability and connect Google for the owner.");
  const resolved = resolveWhenOrThrow(input.when, now);
  const enabled = input.enabled ?? true;

  let timing: Record<string, unknown>;
  if (resolved.kind === "once") {
    const runAt = resolved.runAt.toISOString();
    timing = {
      schedule_kind: "once",
      run_at: runAt,
      cron_expression: null,
      interval_seconds: null,
      timezone: resolved.timezone,
      next_due_at: enabled ? runAt : null,
    };
  } else {
    const schedule = resolved.schedule ?? DEFAULT_OFF_SCHEDULE;
    const draft = {
      id: "new",
      workspace_id: workspaceId,
      schedule_kind: "cron",
      cron_expression: schedule.cron,
      interval_seconds: null,
      timezone: schedule.timezone,
      next_due_at: null,
    } as unknown as ScheduledTaskRow;
    timing = {
      schedule_kind: "cron",
      cron_expression: schedule.cron,
      interval_seconds: null,
      timezone: schedule.timezone,
      next_due_at: enabled && config.onSchedule !== false ? safeNextDueAt(draft, now) : null,
    };
  }

  const { data, error } = await serviceClient
    .from("scheduled_tasks")
    .insert({
      workspace_id: workspaceId,
      task_type: "agent_routine",
      task_key: input.requestId ?? randomUUID(),
      enabled,
      config_json: config,
      ...timing,
      created_by_user_id: creator.userId,
      updated_by_user_id: creator.userId,
      created_via: creator.via,
      created_by_run_id: creator.runId,
      trigger_depth: creator.depth,
      visibility: creator.visibility,
    })
    .select("*")
    .single();
  if (error) {
    if (input.requestId && error.code === UNIQUE_VIOLATION) return routineMadeBefore(workspaceId, creator.userId, input.requestId, { config, when: input.when, timing });
    await recordError({
      workspaceId,
      operation: "commit",
      code: "routine_create_failed",
      message: "Creating a routine failed",
      detail: { schedule_kind: timing.schedule_kind, created_via: creator.via },
      error,
    });
    throw error;
  }

  const created = data as ScheduledTaskRow;
  await captureProductEvent(serviceClient, "routine_created", {
    userId: creator.userId, workspaceId, key: created.id, timestamp: created.created_at,
    properties: { routine_id: created.id, source: creator.via, creator_run_id: creator.runId,
      harness: config.harness, schedule_kind: created.schedule_kind, visibility: creator.visibility,
      on_schedule: config.onSchedule !== false, event_trigger_count: config.events?.length ?? 0 },
  });
  const [routine] = await buildRoutines(workspaceId, [data as ScheduledTaskRow], undefined, creator.userId);
  return routine!;
}
