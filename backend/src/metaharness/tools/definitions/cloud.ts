import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  createCloudEnvironment,
  deleteCloudEnvironment,
  listCloudEnvironments,
  readCloudEnvironment,
  setCloudEnvironmentVariables,
  unsetCloudEnvironmentVariables,
  updateCloudEnvironment,
} from "../../../cloud-environments/store";
import { CloudEnvironmentError } from "../../../cloud-environments/validate";
import { defineTool, refuse, type ToolHandlerResult } from "../tool-registry";
import { requireUser } from "./shared";

const EXEMPT = "A cloud environment is workspace configuration with its own updated_at and updated_by; it adds no workspace event";
const environment = z.string().min(1).max(100).describe("The cloud environment's name or id.");
const destinations = z.array(z.string().max(300)).max(50).describe("host:port entries a cloud session using it may reach on the restricted network, for example db.example.com:5432.");
const dockerfile = z.string().max(65_536).nullable().describe("Dockerfile text for a custom image. Saved only: sessions still boot Draft's image. null clears it.");

async function handled(run: () => Promise<unknown>): Promise<ToolHandlerResult> {
  try {
    return { status: "ok", output: await run() };
  } catch (error) {
    if (error instanceof CloudEnvironmentError) return refuse(error.code, error.message);
    throw error;
  }
}

/**
 * Workspace Cloud Environments: what a cloud session may reach and the env vars it gets. Reads go everywhere a person's
 * tools go. Changes are person-only, never over MCP, and Home asks the person first. No tool ever returns a value.
 */
export function createCloudTools(client: SupabaseClient) {
  const list = defineTool({
    name: "cloud.list_environments", mcp: true, allowedOrigins: ["person"],
    input: z.object({}),
    description: "List the workspace's cloud environments: their names, the destinations they allow and the names of their variables. Values are never shown. Start a cloud session with one by passing its name as cloud_environment to sessions.start.",
    handler: ({ caller }) => handled(() => listCloudEnvironments(client, requireUser(caller, "cloud.list_environments").workspaceId)),
  });

  const read = defineTool({
    name: "cloud.read_environment", mcp: true, allowedOrigins: ["person"],
    input: z.object({ environment }),
    description: "Read one cloud environment: its destinations, variable names (never values) and saved image Dockerfile.",
    handler: ({ input, caller }) => handled(() => readCloudEnvironment(client, requireUser(caller, "cloud.read_environment").workspaceId, input.environment)),
  });

  const create = defineTool({
    name: "cloud.create_environment", eventExempt: EXEMPT, mcp: false, allowedOrigins: ["person"],
    input: z.object({ name: z.string().max(40).describe("A short name: lowercase letters, digits, - and _."), destinations: destinations.optional(), dockerfile: dockerfile.optional() }),
    description: "Create a cloud environment for the workspace. Add its variables with cloud.set_variables.",
    auditArguments: (input) => ({ name: input.name, destinations: input.destinations ?? [], dockerfile_bytes: input.dockerfile?.length ?? 0 }),
    handler: ({ input, caller }) => handled(() => createCloudEnvironment(client, requireUser(caller, "cloud.create_environment"), { name: input.name, destinations: input.destinations, dockerfile: input.dockerfile })),
  });

  const update = defineTool({
    name: "cloud.update_environment", eventExempt: EXEMPT, mcp: false, allowedOrigins: ["person"],
    input: z.object({ environment, name: z.string().max(40).optional().describe("A new name."), destinations: destinations.optional(), dockerfile: dockerfile.optional() }),
    description: "Change a cloud environment's name, destinations or saved Dockerfile. Only the fields given change. Sessions that use it pick up the change when they next wake.",
    auditArguments: (input) => ({ environment: input.environment, name: input.name, destinations: input.destinations, dockerfile_bytes: input.dockerfile === undefined ? undefined : (input.dockerfile?.length ?? 0) }),
    handler: ({ input, caller }) => handled(() => updateCloudEnvironment(client, requireUser(caller, "cloud.update_environment"), input.environment, { name: input.name, destinations: input.destinations, dockerfile: input.dockerfile })),
  });

  const remove = defineTool({
    name: "cloud.delete_environment", eventExempt: EXEMPT, mcp: false, allowedOrigins: ["person"], destructive: true,
    input: z.object({ environment }),
    description: "Delete a cloud environment and its variables. A sleeping session that used it can no longer wake.",
    handler: ({ input, caller }) => handled(() => deleteCloudEnvironment(client, requireUser(caller, "cloud.delete_environment"), input.environment)),
  });

  const setVariables = defineTool({
    name: "cloud.set_variables", eventExempt: EXEMPT, mcp: false, allowedOrigins: ["person"],
    input: z.object({ environment, variables: z.record(z.string(), z.string()).describe("Names and values to add or replace.") }),
    description: "Add or replace env vars of a cloud environment. Values are encrypted and never shown again. Cloud sessions that use it get them when they next start or wake.",
    // The audit row keeps the names only: a value never leaves this call.
    auditArguments: (input) => ({ environment: input.environment, names: Object.keys(input.variables) }),
    handler: ({ input, caller }) => handled(() => setCloudEnvironmentVariables(client, requireUser(caller, "cloud.set_variables"), input.environment, input.variables)),
  });

  const unsetVariables = defineTool({
    name: "cloud.unset_variables", eventExempt: EXEMPT, mcp: false, allowedOrigins: ["person"], destructive: true,
    input: z.object({ environment, names: z.array(z.string().max(128)).min(1).max(100) }),
    description: "Remove env vars from a cloud environment.",
    handler: ({ input, caller }) => handled(() => unsetCloudEnvironmentVariables(client, requireUser(caller, "cloud.unset_variables"), input.environment, input.names)),
  });

  return [list, read, create, update, remove, setVariables, unsetVariables];
}
