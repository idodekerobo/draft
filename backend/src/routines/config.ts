import { routineBuiltInTools } from "draft-core/routines";
import { cloudNativeToolsFor } from "draft-core/run-spec";
import { getHarness, isEffortFor, isKnownModel, type HarnessId } from "draft-core/harnesses";
import { ROUTINE_EVENT_NAMES, type RoutineEventName } from "draft-core/routines";
import { checkRoutineSteps, type RoutineStep } from "draft-core/routine-steps";

export const ROUTINE_RUN_ID_PREFIX = "routine:";
const ROUTINE_HOST_PREFIX = "fly:";
export const ROUTINE_RUN_TIMEOUT_SECONDS = 2 * 60 * 60;
export const ROUTINE_STALE_AFTER_MS = (ROUTINE_RUN_TIMEOUT_SECONDS + 10 * 60) * 1_000;

const TITLE_MAX_CHARS = 120;
const PROMPT_MAX_CHARS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Events that can start a routine, besides its schedule. The list lives in core, with each event's connection. */
export const ROUTINE_EVENTS = ROUTINE_EVENT_NAMES;
export type { RoutineEventName };

/** What a person lets a routine use beyond its defaults. */
export interface RoutineToolsetConfig {
  /** Built-in tools of the routine's harness, from the cloud list. */
  nativeTools: string[];
  /** Remote MCP servers the person connected, and which of their tools the routine may call. */
  mcpServers: Array<{ connectionId: string; tools: "all" | string[] }>;
}

/** What `scheduled_tasks.config_json` holds for an agent routine. */
export interface AgentRoutineConfig {
  title: string;
  prompt: string;
  harness: HarnessId;
  model: string | null;
  /** A reasoning effort the model accepts. Missing means the harness default. */
  reasoningEffort?: string;
  toolset?: RoutineToolsetConfig;
  /** Also start a run when one of these happens. */
  events?: RoutineEventName[];
  /** False when the schedule is off and only triggers and Run now start a run. */
  onSchedule?: false;
  /** Lets the run find people and message teammates. Fixed when the routine is saved, never by the model. */
  canNotify?: boolean;
  /** Lets the run read the owner's own Gmail, while the owner has it connected. Fixed when the routine is saved. */
  canReadGmail?: boolean;
  canEditDrive?: boolean;
  /** Lets the run read the owner's calendars and change events, while the owner has Calendar connected. */
  canUseCalendar?: boolean;
  /** Slack channels the run may post in. */
  postChannels?: "joined" | string[];
  /** The ids of the Draft channels the routine may post to. */
  postRooms?: string[];
  github?: { repos: string[]; access: "read" | "write" };
  /**
   * The built-in tools it may use, from its harness's routine list. Routines saved before this setting have none
   * stored, and keep what they had: a shell, plus any tool in their toolset.
   */
  builtInTools?: string[];
  /**
   * Ordered steps. Each starts its own step runs, and may use only what the routine may use. A routine with none
   * runs as one agent. Checked against the routine's permissions by `checkStepPermissions`, not here.
   */
  steps?: RoutineStep[];
}

/** The built-in tools a routine may use, for a routine saved with or without the setting. */
export function effectiveBuiltInTools(config: Pick<AgentRoutineConfig, "harness" | "builtInTools" | "toolset">): string[] {
  if (config.builtInTools) return config.builtInTools;
  const offered = routineBuiltInTools(config.harness).map((entry) => entry.tool);
  const legacy = config.harness === "claude" ? ["Bash", ...(config.toolset?.nativeTools ?? [])] : (config.toolset?.nativeTools ?? []);
  return offered.filter((tool) => legacy.includes(tool));
}

const ROOM_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type AgentRoutineConfigResult = { ok: true; config: AgentRoutineConfig } | { ok: false; field: "title" | "prompt" | "harness" | "model" | "reasoningEffort" | "toolset" | "events" | "onSchedule" | "canNotify" | "canReadGmail" | "canEditDrive" | "canUseCalendar" | "postChannels" | "postRooms" | "github" | "builtInTools" | "steps" | "body" };

const MAX_MCP_SERVERS = 10;
const MAX_TOOLS_PER_SERVER = 50;

/** Checks a toolset against what a cloud run may be given. Null means it is not valid. */
export function validateRoutineToolset(value: unknown, harness: HarnessId): RoutineToolsetConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { nativeTools = [], mcpServers = [] } = value as Record<string, unknown>;
  if (!Array.isArray(nativeTools) || !Array.isArray(mcpServers) || mcpServers.length > MAX_MCP_SERVERS) return null;

  const allowedNative = cloudNativeToolsFor(harness);
  if (!nativeTools.every((tool) => typeof tool === "string" && allowedNative.includes(tool))) return null;

  const servers: RoutineToolsetConfig["mcpServers"] = [];
  for (const server of mcpServers) {
    if (!server || typeof server !== "object") return null;
    const { connectionId, tools } = server as Record<string, unknown>;
    if (typeof connectionId !== "string" || !UUID.test(connectionId)) return null;
    if (tools !== "all" && !(Array.isArray(tools) && tools.length <= MAX_TOOLS_PER_SERVER && tools.every((tool) => typeof tool === "string" && tool.length > 0))) return null;
    servers.push({ connectionId, tools: tools === "all" ? "all" : [...new Set(tools as string[])] });
  }
  return { nativeTools: [...new Set(nativeTools as string[])], mcpServers: servers };
}

/** Checks field by field so a caller can say which one is wrong. */
export function validateAgentRoutineConfig(value: unknown): AgentRoutineConfigResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, field: "body" };
  const { title, prompt, harness, model, reasoningEffort, toolset, events, onSchedule, canNotify, canReadGmail, canEditDrive, canUseCalendar, postChannels, postRooms, github, builtInTools, steps } = value as Record<string, unknown>;
  if (typeof title !== "string" || !title.trim() || title.trim().length > TITLE_MAX_CHARS) return { ok: false, field: "title" };
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > PROMPT_MAX_CHARS) return { ok: false, field: "prompt" };
  const definition = typeof harness === "string" ? getHarness(harness) : null;
  if (!definition || definition.routineModes.length === 0) return { ok: false, field: "harness" };
  const harnessId = definition.id as HarnessId;
  if (model !== null && (typeof model !== "string" || !isKnownModel(definition.id, model))) return { ok: false, field: "model" };
  if (reasoningEffort != null && (typeof reasoningEffort !== "string" || !isEffortFor(definition.id, model, reasoningEffort))) return { ok: false, field: "reasoningEffort" };
  const validToolset = toolset == null ? undefined : validateRoutineToolset(toolset, harnessId);
  if (toolset != null && !validToolset) return { ok: false, field: "toolset" };
  const offeredTools = routineBuiltInTools(harnessId).map((entry) => entry.tool);
  if (builtInTools !== undefined && !(Array.isArray(builtInTools) && builtInTools.every((tool) => typeof tool === "string" && offeredTools.includes(tool)))) return { ok: false, field: "builtInTools" };
  if (events !== undefined && !(Array.isArray(events) && events.every((event) => (ROUTINE_EVENTS as ReadonlyArray<unknown>).includes(event)))) return { ok: false, field: "events" };
  if (onSchedule !== undefined && typeof onSchedule !== "boolean") return { ok: false, field: "onSchedule" };
  if (canNotify !== undefined && typeof canNotify !== "boolean") return { ok: false, field: "canNotify" };
  if (canReadGmail !== undefined && typeof canReadGmail !== "boolean") return { ok: false, field: "canReadGmail" };
  if (canEditDrive !== undefined && typeof canEditDrive !== "boolean") return { ok: false, field: "canEditDrive" };
  if (canUseCalendar !== undefined && typeof canUseCalendar !== "boolean") return { ok: false, field: "canUseCalendar" };
  if (postChannels !== undefined && postChannels !== "joined" && !(Array.isArray(postChannels) && postChannels.length <= 20 && postChannels.every((channel) => typeof channel === "string" && channel.trim().length > 0 && channel.trim().length <= 80))) return { ok: false, field: "postChannels" };
  if (postRooms !== undefined && !(Array.isArray(postRooms) && postRooms.length > 0 && postRooms.length <= 20 && postRooms.every((room) => typeof room === "string" && ROOM_ID.test(room)))) return { ok: false, field: "postRooms" };
  if (github !== undefined) {
    if (!github || typeof github !== "object" || Array.isArray(github)) return { ok: false, field: "github" };
    const config = github as Record<string, unknown>;
    if (!Array.isArray(config.repos) || config.repos.length > 50 || !config.repos.every((repo) => typeof repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(repo)) || !["read", "write"].includes(config.access as string)) return { ok: false, field: "github" };
  }
  // A custom routine consumes no sources, so its steps cannot fan out over them. Permissions are checked by the caller.
  const checkedSteps = steps === undefined ? null : checkRoutineSteps(steps, { harness: harnessId, routinePermissions: null, allowSourceBatches: false });
  if (checkedSteps && !checkedSteps.ok) return { ok: false, field: "steps" };
  return {
    ok: true,
    config: {
      title: title.trim(),
      prompt,
      harness: harnessId,
      model,
      ...(typeof reasoningEffort === "string" ? { reasoningEffort } : {}),
      ...(validToolset ? { toolset: validToolset } : {}),
      ...(events !== undefined && (events as string[]).length ? { events: [...new Set(events as RoutineEventName[])] } : {}),
      ...(onSchedule === false ? { onSchedule: false as const } : {}),
      ...(canNotify !== undefined ? { canNotify: canNotify as boolean } : {}),
      ...(canReadGmail !== undefined ? { canReadGmail: canReadGmail as boolean } : {}),
      ...(canEditDrive !== undefined ? { canEditDrive: canEditDrive as boolean } : {}),
      ...(canUseCalendar !== undefined ? { canUseCalendar: canUseCalendar as boolean } : {}),
      ...(postRooms !== undefined ? { postRooms: [...new Set((postRooms as string[]).map((room) => room.toLowerCase()))] } : {}),
      ...(postChannels !== undefined ? { postChannels: postChannels === "joined" ? "joined" : [...new Set((postChannels as string[]).map((channel) => channel.trim()))] } : {}),
      ...(builtInTools !== undefined ? { builtInTools: offeredTools.filter((tool) => (builtInTools as string[]).includes(tool)) } : {}),
      ...(checkedSteps?.ok ? { steps: checkedSteps.steps } : {}),
      ...(github !== undefined ? { github: { repos: [...new Set((github as { repos: string[] }).repos)], access: (github as { access: "read" | "write" }).access } } : {}),
    },
  };
}

export function parseAgentRoutineConfig(value: unknown): AgentRoutineConfig | null {
  const result = validateAgentRoutineConfig(value);
  return result.ok ? result.config : null;
}

export const routineHostId = (sessionId: string): string => `${ROUTINE_HOST_PREFIX}${sessionId}`;

// Routine runs reported as routine:<session id> before kind routing. Still read so a run started before the
// change can finish. TODO: remove with the prefix once no such run can be in flight.
export function parseRoutineSessionId(runId: string): string | null {
  if (!runId.startsWith(ROUTINE_RUN_ID_PREFIX)) return null;
  const id = runId.slice(ROUTINE_RUN_ID_PREFIX.length);
  return UUID.test(id) ? id : null;
}
