/**
 * The tools Draft's gateway serves, what a person may limit on them, and who may call them.
 */
import { AGENT_RUN_KINDS, type AgentRunKind, type AgentRunSpec, type PersonId, type UserId, type WorkspaceId } from "./run-spec";

/** Every tool the Draft gateway can serve. Adding a tool starts here. */
export const DRAFT_TOOLS = [
  { name: "context.read", access: "read" },
  { name: "context.write", access: "write" },
  { name: "context.edit", access: "write" },
  { name: "context.list", access: "read" },
  { name: "context.export", access: "read" },
  { name: "sources.search", access: "read" },
  { name: "sources.list", access: "read" },
  { name: "sources.read", access: "read" },
  { name: "sessions.list", access: "read" },
  { name: "sessions.read", access: "read" },
  { name: "sessions.start", access: "write" },
  { name: "sessions.send", access: "write" },
  { name: "sessions.inspect", access: "read" },
  { name: "sessions.interrupt", access: "write" },
  { name: "sessions.watch", access: "write" },
  { name: "sessions.answer", access: "write" },
  { name: "skills.list", access: "read" },
  { name: "skills.read", access: "read" },
  { name: "skills.add", access: "write" },
  { name: "skills.update", access: "write" },
  { name: "skills.delete", access: "write" },
  { name: "routines.list", access: "read" },
  { name: "routines.create", access: "write" },
  { name: "routines.update", access: "write" },
  { name: "routines.delete", access: "write" },
  { name: "routines.run", access: "write" },
  { name: "routines.runs", access: "read" },
  { name: "routines.options", access: "read" },
  { name: "connections.list", access: "read" },
  { name: "connections.connect", access: "write" },
  { name: "connections.disconnect", access: "write" },
  { name: "connections.join", access: "write" },
  { name: "connections.leave", access: "write" },
  { name: "activity.list", access: "read" },
  { name: "workspace.invite_link", access: "write" },
  { name: "connections.read", access: "read" },
  { name: "connections.search", access: "read" },
  { name: "connections.post", access: "write" },
  { name: "connections.create", access: "write" },
  { name: "connections.edit", access: "write" },
  { name: "connections.delete", access: "write" },
  { name: "github.credential", access: "read" },
  { name: "people.find", access: "read" },
  { name: "people.create", access: "write" },
  { name: "people.update", access: "write" },
  // A tool that grants or removes access needs a person to confirm each call an agent makes on their behalf.
  { name: "people.approve", access: "write", needsApproval: true },
  { name: "people.reject", access: "write", needsApproval: true },
  { name: "home.needs_you", access: "read" },
  { name: "home.dismiss_get_started", access: "write" },
  { name: "notifications.send", access: "write" },
  { name: "notifications.respond", access: "write" },
  { name: "notifications.list", access: "read" },
  { name: "notifications.status", access: "read" },
  { name: "rooms.list", access: "read" },
  { name: "rooms.read", access: "read" },
  { name: "rooms.post", access: "write" },
  { name: "rooms.create", access: "write" },
  { name: "files.create", access: "write" },
  { name: "webhooks.list", access: "read" },
  { name: "webhooks.create", access: "write", needsApproval: true },
  { name: "webhooks.revoke", access: "write", needsApproval: true },
  { name: "cloud.list_environments", access: "read" },
  { name: "cloud.read_environment", access: "read" },
  // Changing what a cloud session may reach, or the secrets it gets, is always a person's decision.
  { name: "cloud.create_environment", access: "write", needsApproval: true },
  { name: "cloud.update_environment", access: "write", needsApproval: true },
  { name: "cloud.delete_environment", access: "write", needsApproval: true },
  { name: "cloud.set_variables", access: "write", needsApproval: true },
  { name: "cloud.unset_variables", access: "write", needsApproval: true },
] as const;
export type DraftToolName = (typeof DRAFT_TOOLS)[number]["name"];
export type DraftToolAccess = (typeof DRAFT_TOOLS)[number]["access"];

/** True for a tool that grants or removes access: an agent acting for a person may call it only after that person confirms the call. */
export const toolNeedsApproval = (name: string): boolean => DRAFT_TOOLS.some((tool) => tool.name === name && "needsApproval" in tool && tool.needsApproval === true);

export const isDraftToolName = (name: unknown): name is DraftToolName =>
  DRAFT_TOOLS.some((tool) => tool.name === name);

/** Limits a person can put on a tool. A tool with no entry has no limits. */
export interface DraftToolLimits {
  "context.read": Record<string, never>;
  "context.write": { pathPrefixes?: ReadonlyArray<string> };
  "context.edit": { pathPrefixes?: ReadonlyArray<string> };
  "context.list": Record<string, never>;
  "context.export": Record<string, never>;
  "sources.search": Record<string, never>;
  "sources.list": Record<string, never>;
  "sources.read": Record<string, never>;
  "sessions.list": Record<string, never>;
  "sessions.read": Record<string, never>;
  "sessions.start": Record<string, never>;
  "sessions.send": Record<string, never>;
  "sessions.inspect": Record<string, never>;
  "sessions.interrupt": Record<string, never>;
  "sessions.watch": Record<string, never>;
  "sessions.answer": Record<string, never>;
  "skills.list": Record<string, never>;
  "skills.read": Record<string, never>;
  "skills.add": Record<string, never>;
  "skills.update": Record<string, never>;
  "skills.delete": Record<string, never>;
  "routines.list": Record<string, never>;
  "routines.create": { maxPerRun?: number };
  "routines.update": Record<string, never>;
  "routines.delete": Record<string, never>;
  "routines.run": Record<string, never>;
  "routines.runs": Record<string, never>;
  "routines.options": Record<string, never>;
  "connections.list": Record<string, never>;
  "connections.connect": Record<string, never>;
  "connections.disconnect": Record<string, never>;
  "connections.join": Record<string, never>;
  "connections.leave": Record<string, never>;
  "activity.list": Record<string, never>;
  "workspace.invite_link": Record<string, never>;
  "connections.read": Record<string, never>;
  "connections.search": Record<string, never>;
  /** Slack is the only provider that posts today, so `channels` is a Slack channel id or name. */
  "connections.create": { maxPerRun?: number };
  "connections.edit": { maxPerRun?: number };
  "connections.delete": { maxPerRun?: number };
  "connections.post": { channels?: "joined" | ReadonlyArray<string>; maxPerRun?: number };
  "github.credential": { repos?: ReadonlyArray<string> | "connected"; access?: "read" | "write" };
  "people.find": Record<string, never>;
  "people.create": { maxPerRun?: number };
  "people.update": { maxPerRun?: number };
  "people.approve": Record<string, never>;
  "people.reject": Record<string, never>;
  "home.needs_you": Record<string, never>;
  "home.dismiss_get_started": Record<string, never>;
  "notifications.list": Record<string, never>;
  /** `recipients` is who the run may message: its own user, any member, or these people. */
  "notifications.send": { recipients?: "self" | "members" | ReadonlyArray<PersonId>; maxPerRun?: number; types?: ReadonlyArray<"message" | "todo" | "question"> };
  /** `actions` is what a run may do to an open question. A person's own actions need no permission. */
  "notifications.respond": { actions: ReadonlyArray<"settle" | "retract"> };
  "notifications.status": Record<string, never>;
  "rooms.list": Record<string, never>;
  "rooms.read": Record<string, never>;
  "rooms.create": Record<string, never>;
  /** `rooms` is the ids of the Draft channels the run may post to. */
  "rooms.post": { rooms: ReadonlyArray<string>; maxPerRun?: number };
  "files.create": { rooms: ReadonlyArray<string>; maxPerRun?: number };
  "webhooks.list": Record<string, never>;
  "webhooks.create": Record<string, never>;
  "webhooks.revoke": Record<string, never>;
  "cloud.list_environments": Record<string, never>;
  "cloud.read_environment": Record<string, never>;
  "cloud.create_environment": Record<string, never>;
  "cloud.update_environment": Record<string, never>;
  "cloud.delete_environment": Record<string, never>;
  "cloud.set_variables": Record<string, never>;
  "cloud.unset_variables": Record<string, never>;
}

export interface DraftToolPermission<T extends DraftToolName = DraftToolName> {
  tool: T;
  /** The provider this permission covers, for a tool that takes a `provider` input. Other tools leave it out. */
  provider?: string;
  limits?: DraftToolLimits[T];
}

/** A person-approved rule, saved on the run when it starts, that lets the run call one Draft tool. */
export type AnyDraftToolPermission = { [T in DraftToolName]: DraftToolPermission<T> }[DraftToolName];

/** What a routine and a synthesis run may do with Draft's tools today: read any context and write any document. */
export const CONTEXT_READ_WRITE_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [{ tool: "context.read" }, { tool: "context.write" }, { tool: "context.edit" }];

/** What a routine may read from the shared company brain. */
export const ROUTINE_READ_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [
  { tool: "context.read" }, { tool: "context.list" }, { tool: "context.write" }, { tool: "context.edit" }, { tool: "activity.list" },
  { tool: "sources.search" }, { tool: "sources.list" }, { tool: "sources.read" }, { tool: "skills.list" }, { tool: "skills.read" },
];

/** What a synthesis run may read: context, every source, and skills. It writes nothing with these. */
export const SYNTHESIS_READ_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [
  { tool: "context.read" }, { tool: "context.list" }, { tool: "activity.list" },
  { tool: "sources.search" }, { tool: "sources.list" }, { tool: "sources.read" },
  { tool: "skills.list" }, { tool: "skills.read" },
];

/** The people tools a synthesis step may use to keep the roster right. None of them sends a message. */
const SYNTHESIS_PEOPLE_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [
  { tool: "people.find" },
  { tool: "people.create" },
  { tool: "people.update" },
  { tool: "notifications.status" },
  { tool: "people.approve" },
  { tool: "people.reject" },
];

/** Synthesis may ask a person a question, and send nothing else: at most three a run. */
export const SYNTHESIS_QUESTION_PERMISSION: AnyDraftToolPermission = { tool: "notifications.send", limits: { recipients: "members", types: ["question"], maxPerRun: 3 } };

/** Synthesis keeps the open questions current: it settles one from sources, or retracts one that stopped mattering. */
export const SYNTHESIS_RESPOND_PERMISSION: AnyDraftToolPermission = { tool: "notifications.respond", limits: { actions: ["settle", "retract"] } };

/** Synthesis maintains the shared context and people for the workspace. */
export const SYNTHESIS_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [
  ...CONTEXT_READ_WRITE_PERMISSIONS,
  ...SYNTHESIS_READ_PERMISSIONS.filter((permission) => permission.tool !== "context.read"),
  ...SYNTHESIS_PEOPLE_PERMISSIONS.slice(0, 3),
  SYNTHESIS_QUESTION_PERMISSION,
  SYNTHESIS_RESPOND_PERMISSION,
  ...SYNTHESIS_PEOPLE_PERMISSIONS.slice(3),
];

/**
 * What each synthesis step may use. A step only narrows `SYNTHESIS_PERMISSIONS`. No step may change routines or send
 * a message. Organize alone may ask questions.
 * Gather writes nothing. The run adds the code and connection reads that the workspace's connections allow.
 */
export const GATHER_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = SYNTHESIS_READ_PERMISSIONS;
export const RECONCILE_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [...SYNTHESIS_READ_PERMISSIONS, { tool: "context.edit" }, { tool: "context.write" }];
export const ORGANIZE_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [...SYNTHESIS_READ_PERMISSIONS, { tool: "context.edit" }, { tool: "context.write" }, ...SYNTHESIS_PEOPLE_PERMISSIONS, SYNTHESIS_QUESTION_PERMISSION, SYNTHESIS_RESPOND_PERMISSION];
export const MEMORY_PERMISSIONS: ReadonlyArray<AnyDraftToolPermission> = [...SYNTHESIS_READ_PERMISSIONS, { tool: "context.edit" }, { tool: "context.write" }];

/** Where a call came in. `app` is an older app with an unknown surface; only CLI/MCP count as external agent queries. */
export type UserCallSurface = "mcp" | "cli" | "web_app" | "desktop_app" | "app";

/** Where a call comes from: a signed-in person through one surface, or an agent run. */
export type CallerOrigin =
  | {
      kind: "person";
      userId: UserId;
      via: UserCallSurface;
      /** The Draft run that uses this person's authority, such as Home's. Set only by `ownerRunCaller`. */
      run?: AgentRunSpec;
    }
  | { kind: "run"; run: AgentRunSpec };

/** Who is calling a tool. Each surface proves this its own way, then hands the gateway this value. */
export type ToolCaller = {
  workspaceId: WorkspaceId;
  /** The person who confirmed this exact call on an approval card. Only the backend sets it, after the card is answered. */
  approvedBy?: UserId;
  /** Whose private data the call may use. Null means the workspace's shared data only. A person is their own userId. */
  onBehalfOf: UserId | null;
  origin: CallerOrigin;
  /** The Draft run this call is made for, proven by the edge. Used for attribution and spawn limits, not for run limits. */
  requestingRun?: RequestingRun;
  /** The Draft session this call is made from, proven by the edge. */
  sessionId?: string;
};

/** A Draft run behind a call, and the session it belongs to when it has one. */
export type RequestingRun = { id: string; sessionId: string | null };

/** A caller whose origin is a signed-in person. */
export type PersonCaller = ToolCaller & { origin: Extract<CallerOrigin, { kind: "person" }> };

/** Which callers a tool allows: a signed-in person, or one agent run kind. */
export type AllowedOrigin = "person" | AgentRunKind;

/** Every agent run kind. A tool open to runs allows all of them. */
export const ANY_RUN: ReadonlyArray<AllowedOrigin> = AGENT_RUN_KINDS;

export const personCaller = (input: { userId: UserId; workspaceId: WorkspaceId; via: UserCallSurface }): ToolCaller =>
  ({ workspaceId: input.workspaceId, onBehalfOf: input.userId, origin: { kind: "person", userId: input.userId, via: input.via } });

/**
 * An agent run that acts with its owner's authority, as Home does. Tools check the owner's permissions as for a person,
 * and the run's own limits, audit rows and attribution apply too. Only the backend builds this, from a run it started.
 */
export function ownerRunCaller(run: AgentRunSpec, via: UserCallSurface = "app", approvedBy?: UserId): ToolCaller {
  if (!run.onBehalfOf) throw new Error("A run needs an owner to act with the owner's authority");
  return { workspaceId: run.workspaceId, onBehalfOf: run.onBehalfOf, ...(approvedBy ? { approvedBy } : {}), origin: { kind: "person", userId: run.onBehalfOf, via, run } };
}

/** The run behind a call: a run's own, or the run an owner-run caller carries. Null for a person's own call. */
export const callerRun = (caller: ToolCaller): AgentRunSpec | null => caller.origin.run ?? null;

/** The run a call is made for: the one the edge proved, else the run an owner-run caller carries. */
export const requestingRunOf = (caller: ToolCaller): RequestingRun | null =>
  caller.requestingRun ?? (callerRun(caller) ? { id: callerRun(caller)!.id, sessionId: caller.sessionId ?? null } : null);

export const runCaller = (run: AgentRunSpec): ToolCaller =>
  ({ workspaceId: run.workspaceId, onBehalfOf: run.onBehalfOf, origin: { kind: "run", run } });

export const originKind = (caller: ToolCaller): AllowedOrigin =>
  caller.origin.kind === "person" ? "person" : caller.origin.run.kind;

/** The permission that lets this run call the tool, or null when it has none. With a provider, only a permission for that provider counts. */
export function findToolPermission(run: AgentRunSpec, tool: DraftToolName, provider?: string): AnyDraftToolPermission | null {
  return run.permissions.find((permission) => permission.tool === tool && (provider === undefined || permission.provider === provider)) ?? null;
}
