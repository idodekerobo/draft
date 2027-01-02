import { cloudToolsetFor, requireRoutineAdapter } from "draft-core/harnesses";
import { SANDBOX_RUN_DIRECTORY, cronTrigger, sandboxComputer, sandboxExecution, parseAgentRunId, parseContextVersionId, parseConnectionId, parseUserId, parseWorkspaceId, type AgentRunSpec, type AgentRunTrigger } from "draft-core/run-spec";
import { ROUTINE_READ_PERMISSIONS, type AnyDraftToolPermission } from "draft-core/tools";
import { effectiveBuiltInTools, type AgentRoutineConfig } from "./config";

/** What a routine may call through Draft today. It reads and writes context. */
export const ROUTINE_PERMISSIONS = ROUTINE_READ_PERMISSIONS;

/** Built-in tools every routine has, whatever it picked: reading for Claude Code, the shell Codex always runs. Synthesis never gets a shell. */
export const ROUTINE_ALWAYS_ON_NATIVE_TOOLS: Record<AgentRoutineConfig["harness"], ReadonlyArray<string>> = {
  claude: ["Grep"],
  codex: ["shell"],
};

/** A routine that may message teammates: it can find people and notify any member, up to this many times a run. */
export const ROUTINE_NOTIFY_MAX_PER_RUN = 15;

/** How many routines one run may create. */
export const ROUTINE_CREATE_MAX_PER_RUN = 5;

/**
 * What a routine may call. Messaging is off unless the routine was saved with canNotify. Gmail needs canReadGmail
 *, Drive writes need canEditDrive and Calendar needs canUseCalendar, each with the owner's own live connection, from `ownerProviders`. Routine tools are checked per call.
 */
export function routinePermissions(
  routine: Pick<AgentRoutineConfig, "canNotify" | "canReadGmail" | "canEditDrive" | "canUseCalendar" | "postChannels" | "postRooms" | "github">,
  ownerProviders: ReadonlySet<string> = new Set(),
): ReadonlyArray<AnyDraftToolPermission> {
  const permissions: AnyDraftToolPermission[] = [
    ...ROUTINE_PERMISSIONS,
    { tool: "routines.create", limits: { maxPerRun: ROUTINE_CREATE_MAX_PER_RUN } },
    { tool: "routines.update" }, { tool: "routines.delete" }, { tool: "routines.list" }, { tool: "routines.run" }, { tool: "routines.runs" },
    { tool: "rooms.list" }, { tool: "rooms.read" }, { tool: "people.find" }, { tool: "sessions.list" }, { tool: "sessions.read" }, { tool: "sessions.start" }, { tool: "sessions.inspect" }, { tool: "sessions.send" },
  ];
  // Every routine reads and may fix the workspace's setup script and allowed hosts. None may touch its secrets.
  permissions.push({ tool: "cloud.read_environment" }, { tool: "cloud.update_environment" });
  if (routine.canNotify) permissions.push({ tool: "notifications.send", limits: { recipients: "members", maxPerRun: ROUTINE_NOTIFY_MAX_PER_RUN } }, { tool: "notifications.respond", limits: { actions: ["settle"] } }, { tool: "notifications.status" });
  if (routine.postChannels) permissions.push(
    { tool: "connections.list", provider: "slack" }, { tool: "connections.read", provider: "slack" },
    { tool: "connections.post", provider: "slack", limits: { channels: routine.postChannels, maxPerRun: 10 } },
  );
  if (routine.postRooms) permissions.push(
    { tool: "rooms.post", limits: { rooms: routine.postRooms, maxPerRun: 10 } },
    { tool: "files.create", limits: { rooms: routine.postRooms, maxPerRun: 10 } },
  );
  if (routine.github) permissions.push({ tool: "github.credential", limits: routine.github });
  if (routine.canReadGmail && ownerProviders.has("gmail")) permissions.push(
    { tool: "connections.list", provider: "gmail" }, { tool: "connections.search", provider: "gmail" }, { tool: "connections.read", provider: "gmail" },
  );
  if (routine.canEditDrive && ownerProviders.has("google_drive")) permissions.push(
    { tool: "connections.list", provider: "google_drive" }, { tool: "connections.search", provider: "google_drive" },
    { tool: "connections.read", provider: "google_drive" },
    { tool: "connections.edit", provider: "google_drive", limits: { maxPerRun: 20 } },
    { tool: "connections.create", provider: "google_drive", limits: { maxPerRun: 5 } },
    { tool: "connections.post", provider: "google_drive", limits: { maxPerRun: 10 } },
  );
  if (routine.canUseCalendar && ownerProviders.has("google_calendar")) permissions.push(
    { tool: "connections.list", provider: "google_calendar" }, { tool: "connections.search", provider: "google_calendar" },
    { tool: "connections.read", provider: "google_calendar" },
    { tool: "connections.create", provider: "google_calendar", limits: { maxPerRun: 10 } },
    { tool: "connections.edit", provider: "google_calendar", limits: { maxPerRun: 20 } },
    { tool: "connections.delete", provider: "google_calendar", limits: { maxPerRun: 10 } },
  );
  return permissions;
}

export interface RoutineRunSpecInput {
  id: string;
  workspaceId: string;
  scheduledTaskId: string;
  /** The routine's owner. The run acts as this user. */
  ownerUserId: string;
  occurrenceAt: string;
  /** Why the run started, when it was not the schedule. Defaults to the cron occurrence. */
  trigger?: AgentRunTrigger;
  routine: AgentRoutineConfig;
  /** The context version the run's files come from. */
  contextVersionId: string;
  /** The connections the run may use, already checked as usable by its owner. */
  mcpServers?: ReadonlyArray<{ connectionId: string; tools: "all" | string[] }>;
  /** Providers of the owner's own live connections, checked at launch. */
  ownerConnectionProviders?: ReadonlySet<string>;
}

export function buildRoutineRunSpec(input: RoutineRunSpecInput): AgentRunSpec {
  return {
    id: parseAgentRunId(input.id),
    kind: "routine",
    workspaceId: parseWorkspaceId(input.workspaceId),
    trigger: input.trigger ?? cronTrigger(input.scheduledTaskId, input.occurrenceAt),
    onBehalfOf: parseUserId(input.ownerUserId),
    execution: sandboxExecution(requireRoutineAdapter(input.routine.harness)),
    toolset: cloudToolsetFor(input.routine.harness, {
      nativeTools: [...ROUTINE_ALWAYS_ON_NATIVE_TOOLS[input.routine.harness], ...effectiveBuiltInTools(input.routine)],
      mcpServers: (input.mcpServers ?? []).map((server) => ({ connectionId: parseConnectionId(server.connectionId), tools: server.tools })),
    }),
    computer: sandboxComputer("open", SANDBOX_RUN_DIRECTORY),
    harness: input.routine.harness,
    model: input.routine.model,
    reasoningEffort: input.routine.reasoningEffort ?? null,
    instructions: input.routine.prompt,
    inputs: { contextVersionId: parseContextVersionId(input.contextVersionId) },
    permissions: routinePermissions(input.routine, input.ownerConnectionProviders),
    output: { type: "text" },
  };
}
