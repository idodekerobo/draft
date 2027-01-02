import type { SupabaseClient } from "@supabase/supabase-js";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AgentRunSpec } from "draft-core/run-spec";
import { personCaller, runCaller, type ToolCaller, type RequestingRun } from "draft-core/tools";
import { auditToDatabase, loadActiveAgentRunSpec } from "../runs/agent-run-store";
import { parseToolArgs, toHttpResponse } from "./http-result";
import { invokeTool, type InvokeToolDeps } from "./invoke-tool";
import { toMcpResult } from "./mcp-result";
import { remoteToolsForRun } from "./remote-mcp";
import { AgentRunTokenError, verifyAgentRunToken } from "../runs/run-token";
import { describeTools, type RegisteredTool, type ToolRegistry } from "./tool-registry";
import { userInvokeDeps } from "./user-gateway";
import { withCloudGithubAccess } from "../sessions/cloud/github-access";

export interface RunGatewayDeps {
  client: SupabaseClient;
  /** Reads the signing secret when a request arrives, so a missing setting fails the request and not startup. */
  secret: () => string;
  registry: ToolRegistry;
  /** The tools a run reaches through its connections. They are looked up for each request. */
  remoteTools?: (run: AgentRunSpec) => Promise<RegisteredTool[]>;
  now?: () => number;
}

type Authenticated = { ok: true; run: AgentRunSpec } | { ok: false; response: Response };

const unauthorized = (): Authenticated => ({ ok: false, response: new Response(null, { status: 401 }) });

/**
 * The run-scoped edge. A run proves itself with its token, and the gateway builds the ToolCaller.
 * Everything after that is invokeTool, the same for the MCP route and the HTTP route.
 */
export function createRunGateway(deps: RunGatewayDeps) {
  const auditMcp = auditToDatabase(deps.client, undefined, { surface: "mcp" });
  const auditHttp = auditToDatabase(deps.client, undefined, { surface: "cli" });
  const remoteTools = deps.remoteTools ?? ((run: AgentRunSpec) => remoteToolsForRun(deps.client, run));

  /** Draft's tools plus the ones this run reaches through its connections. */
  async function depsFor(run: AgentRunSpec, surface: "mcp" | "cli"): Promise<InvokeToolDeps> {
    const remote = await remoteTools(run);
    return { registry: remote.length > 0 ? deps.registry.extendedWith(remote) : deps.registry, audit: surface === "mcp" ? auditMcp : auditHttp, now: deps.now };
  }

  /**
   * An interactive run that acts for a person is that person's own agent, as a local session is. It also gets
   * every tool the person can call over MCP, called as the person. Null for any other run.
   */
  async function personToolsFor(run: AgentRunSpec, runDeps: InvokeToolDeps): Promise<{ deps: InvokeToolDeps; caller: ToolCaller; tools: RegisteredTool[] } | null> {
    if (run.kind !== "interactive" || !run.onBehalfOf) return null;
    const runTools = new Set(runDeps.registry.listFor(run).map((tool) => tool.name));
    const sessionId = await sessionOf(run);
    const requestingRun: RequestingRun = { id: run.id, sessionId };
    return {
      deps: { ...userInvokeDeps(deps.client, deps.registry, sessionId ?? undefined), now: deps.now },
      caller: { ...personCaller({ userId: run.onBehalfOf, workspaceId: run.workspaceId, via: "mcp" }), requestingRun, ...(sessionId ? { sessionId } : {}) },
      tools: deps.registry.listForUser().filter((tool) => tool.mcp && !tool.ownAgentOnly && !runTools.has(tool.name)),
    };
  }

  /** The session a run works in, from the run's own row. Null for a run without one. */
  async function sessionOf(run: AgentRunSpec): Promise<string | null> {
    const { data, error } = await deps.client.from("agent_runs").select("session_id").eq("id", run.id).maybeSingle();
    if (error) throw error;
    return (data as { session_id: string | null } | null)?.session_id ?? null;
  }

  async function authenticate(request: Request, runId: string): Promise<Authenticated> {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return unauthorized();
    try {
      const claims = verifyAgentRunToken(header.slice("Bearer ".length), deps.secret(), { now: deps.now?.() });
      if (claims.runId !== runId) return unauthorized();
      // A host token runs the session host, not the agent, so it is not a tool credential.
      if (claims.scope === "host") return { ok: false, response: Response.json({ ok: false, error: "token_scope" }, { status: 403 }) };
      const run = await loadActiveAgentRunSpec(deps.client, runId);
      if (!run || run.workspaceId !== claims.workspaceId) return unauthorized();
      return { ok: true, run: withCloudGithubAccess(run) };
    } catch (error) {
      if (error instanceof AgentRunTokenError) return unauthorized();
      throw error;
    }
  }

  async function listTools(request: Request, runId: string): Promise<Response> {
    const auth = await authenticate(request, runId);
    if (!auth.ok) return auth.response;
    const runDeps = await depsFor(auth.run, "cli");
    const person = await personToolsFor(auth.run, runDeps);
    const tools = describeTools([...runDeps.registry.listFor(auth.run), ...(person?.tools ?? [])]);
    return Response.json({ tools });
  }

  async function callTool(request: Request, runId: string, toolName: string): Promise<Response> {
    const auth = await authenticate(request, runId);
    if (!auth.ok) return auth.response;
    const body = parseToolArgs(await request.text());
    if (!body.ok) return body.response;
    const runDeps = await depsFor(auth.run, "cli");
    const person = await personToolsFor(auth.run, runDeps);
    const result = person?.tools.some((tool) => tool.name === toolName)
      ? await invokeTool(person.deps, person.caller, toolName, body.args)
      : await invokeTool(runDeps, runCaller(auth.run), toolName, body.args);
    return toHttpResponse(result);
  }

  async function mcp(request: Request, runId: string): Promise<Response> {
    const auth = await authenticate(request, runId);
    if (!auth.ok) return auth.response;
    const run = auth.run;
    const requestDeps = await depsFor(run, "mcp");
    const person = await personToolsFor(run, requestDeps);
    // Stateless, like the person-facing MCP: a fresh server per request that lists only this run's tools.
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "draft", version: "1.0.0" });
      for (const tool of requestDeps.registry.listFor(run)) {
        server.registerTool(
          tool.name,
          { description: tool.description, inputSchema: tool.inputSchema as z.ZodObject },
          async (args: unknown) => toMcpResult(await invokeTool(requestDeps, runCaller(run), tool.name, args)),
        );
      }
      for (const tool of person?.tools ?? []) {
        server.registerTool(
          tool.name,
          { description: tool.description, inputSchema: tool.inputSchema as z.ZodObject },
          async (args: unknown) => toMcpResult(await invokeTool(person!.deps, person!.caller, tool.name, args)),
        );
      }
      return server;
    });
    return handler.fetch(request);
  }

  return { listTools, callTool, mcp };
}
