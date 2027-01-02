import { z } from "zod";
import { type AgentRunSpec } from "draft-core/run-spec";
import type { WorkspaceEventType, WorkspaceEventVisibility } from "../../types/enums";
import { ANY_RUN, DRAFT_TOOLS, findToolPermission, type AllowedOrigin, type DraftToolAccess, type DraftToolLimits, type DraftToolName, type ToolCaller } from "draft-core/tools";

export interface ToolContext<I> {
  input: I;
  caller: ToolCaller;
}

/**
 * A handler returns "conflict" when the caller must change its request and try again, and "refused" when the
 * call ran and the answer is no (no context yet, a name already taken). A refusal has a stable code and a message.
 */
export type ToolHandlerResult =
  | { status: "ok"; output: unknown; summary?: string }
  | { status: "conflict"; output: unknown; summary?: string }
  | { status: "refused"; code: string; message: string };

export const refuse = (code: string, message: string): ToolHandlerResult => ({ status: "refused", code, message });

/** The workspace event a successful call leaves. The server writes it, never the model. */
export interface ToolEvent {
  type: WorkspaceEventType;
  /** No message text: a private notification's body never enters the event log. */
  summary: string;
  payload?: Record<string, unknown>;
  contextVersionId?: string;
  visibility?: WorkspaceEventVisibility;
  /** Required when visibility is "private". */
  audiencePersonId?: string;
}

/** What a tool author writes. The handler sees its input already parsed. */
export interface ToolSpec<N extends DraftToolName, S extends z.ZodType> {
  name: N;
  description: string;
  /** Who may call it. Omitted means a person and any run. A tool that needs a person's identity says "person" only. */
  allowedOrigins?: ReadonlyArray<AllowedOrigin>;
  /** True when the person-facing MCP server offers this tool. */
  mcp?: boolean;
  /** True for a tool only a person's own agent may call over MCP: never an agent in a sandbox acting for them. */
  ownAgentOnly?: boolean;
  /** False for credentials and other HTTP-only tools that are not for model discovery. */
  modelVisible?: boolean;
  /** True when the tool removes something, so a client should ask before calling it. */
  destructive?: boolean;
  input: S;
  /** For a tool that takes a `provider` input: the provider a call is for, so a run needs a permission for that provider. */
  providerOf?: (input: z.output<S>) => string | undefined;
  /** Returns a reason when the input is outside the run's limits for this tool, or null when it is inside. */
  checkLimits?: (limits: DraftToolLimits[N] | undefined, input: z.output<S>) => string | null;
  /** What the audit row stores for this call. The default is the input as received. */
  auditArguments?: (input: z.output<S>) => Record<string, unknown>;
  /**
   * The event to record after a call that returned ok, or null for none. Every tool that changes state sets this or
   * `eventExempt`; a test enforces it.
   */
  event?: (input: z.output<S>, output: unknown) => ToolEvent | null;
  /** Set on a tool that changes state but leaves no event here, with the reason. */
  eventExempt?: string;
  handler: (context: ToolContext<z.output<S>>) => Promise<ToolHandlerResult>;
}

/** An error whose message is meant for the agent that called the tool, such as a refusal from a remote server. */
export class ToolUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolUserError";
  }
}

/** The permission a run holds for a tool, with its limits, or null when it holds none. */
export type RunPermission = { limits?: unknown } | null;

/** A tool as the registry holds it. Parsing and limit checks are bound to the right types already. */
export interface RegisteredTool {
  /** A Draft tool name, or for a remote server's tool a name the gateway made up. */
  name: string;
  access: DraftToolAccess;
  description: string;
  allowedOrigins: ReadonlyArray<AllowedOrigin>;
  /** True when the person-facing MCP server offers this tool. */
  mcp: boolean;
  /** See ToolSpec.ownAgentOnly. */
  ownAgentOnly: boolean;
  modelVisible: boolean;
  destructive: boolean;
  inputSchema: z.ZodType;
  /** Null when the input is valid and inside the limits, otherwise the reason. Parsing errors are reported by `parse`. */
  parse: (raw: unknown) => { ok: true; value: unknown } | { ok: false; issues: string[] };
  /** The provider a call is for, when this tool is permitted per provider. Absent for every other tool. */
  providerOf?: (value: unknown) => string | undefined;
  /** How a run comes to hold this tool. Draft's own tools come from the run's permissions. With a parsed value, a per-provider tool needs a permission for that value's provider. */
  permission: (run: AgentRunSpec, value?: unknown) => RunPermission;
  checkLimits: (limits: unknown, value: unknown) => string | null;
  auditArguments: (value: unknown) => Record<string, unknown>;
  /** See ToolSpec.event. */
  event?: (value: unknown, output: unknown) => ToolEvent | null;
  eventExempt?: string;
  run: (caller: ToolCaller, value: unknown) => Promise<ToolHandlerResult>;
}

/** `access` is read from the core list of tools, so it is stated once. */
export function defineTool<N extends DraftToolName, S extends z.ZodType>(spec: ToolSpec<N, S>): RegisteredTool {
  const entry = DRAFT_TOOLS.find((tool) => tool.name === spec.name);
  if (!entry) throw new Error(`Unknown Draft tool: ${spec.name}`);
  return {
    name: spec.name,
    access: entry.access,
    description: spec.description,
    allowedOrigins: spec.allowedOrigins ?? ["person", ...ANY_RUN],
    mcp: spec.mcp ?? false,
    ownAgentOnly: spec.ownAgentOnly ?? false,
    modelVisible: spec.modelVisible ?? true,
    destructive: spec.destructive ?? false,
    inputSchema: spec.input,
    providerOf: spec.providerOf ? (value) => spec.providerOf!(value as z.output<S>) : undefined,
    permission: (run, value) => findToolPermission(run, spec.name, value !== undefined ? spec.providerOf?.(value as z.output<S>) : undefined),
    parse(raw) {
      const result = spec.input.safeParse(raw);
      if (result.success) return { ok: true, value: result.data };
      return { ok: false, issues: result.error.issues.map((issue) => `${issue.path.join(".") || "(input)"}: ${issue.message}`) };
    },
    // The gateway only passes limits it found under this tool's name and a value this tool parsed.
    checkLimits: (limits, value) =>
      spec.checkLimits ? spec.checkLimits(limits as DraftToolLimits[N] | undefined, value as z.output<S>) : null,
    auditArguments: (value) =>
      spec.auditArguments ? spec.auditArguments(value as z.output<S>) : (value as Record<string, unknown>),
    event: spec.event ? (value, output) => spec.event!(value as z.output<S>, output) : undefined,
    eventExempt: spec.eventExempt,
    run: (caller, value) => spec.handler({ input: value as z.output<S>, caller }),
  };
}

/** What a client is told about each tool: its name, access, description and the JSON schema of its input. */
export function describeTools(tools: ReadonlyArray<RegisteredTool>) {
  return tools.map((tool) => ({
    name: tool.name,
    access: tool.access,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.inputSchema),
  }));
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(definitions: ReadonlyArray<RegisteredTool>) {
    for (const definition of definitions) {
      if (this.tools.has(definition.name)) throw new Error(`Tool registered twice: ${definition.name}`);
      this.tools.set(definition.name, definition);
    }
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  list(): ReadonlyArray<RegisteredTool> {
    return [...this.tools.values()];
  }

  /** The tools this run's model may see. A hidden tool, such as a credential, is still callable by name. */
  listFor(run: AgentRunSpec): ReadonlyArray<RegisteredTool> {
    return this.list().filter((tool) => tool.modelVisible && tool.allowedOrigins.includes(run.kind) && tool.permission(run) !== null);
  }

  /** The same tools plus these. Used per request, for the tools a run reaches through a connection. */
  extendedWith(extra: ReadonlyArray<RegisteredTool>): ToolRegistry {
    return new ToolRegistry([...this.list(), ...extra]);
  }

  /** The tools a signed-in person may call. */
  listForUser(): ReadonlyArray<RegisteredTool> {
    return this.list().filter((tool) => tool.allowedOrigins.includes("person"));
  }
}
