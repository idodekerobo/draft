import type { SupabaseClient } from "@supabase/supabase-js";
import { CURRENT_CREDENTIAL_KEY_VERSION, decryptCredentialPayload, encryptCredentialPayload } from "../credentials/crypto";
import { CloudEnvironmentError, MAX_VARIABLES, checkDestinations, checkDockerfile, checkEnvironmentName, checkVariableName, checkVariableValue } from "./validate";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMNS = "id, workspace_id, name, allowed_destinations, image_dockerfile, image_ref, image_build_status, image_build_error, created_at, updated_at, deleted_at";

interface EnvironmentRow {
  id: string;
  workspace_id: string;
  name: string;
  allowed_destinations: string[];
  image_dockerfile: string | null;
  image_ref: string | null;
  image_build_status: string | null;
  image_build_error: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** What a tool returns about an environment. It never holds a variable's value. */
export interface CloudEnvironmentView {
  id: string;
  name: string;
  allowed_destinations: string[];
  variables: Array<{ name: string; updated_at: string }>;
  image: { dockerfile: string | null; ref: string | null; build_status: string | null; build_error: string | null };
  updated_at: string;
}

/** What a cloud session's sandbox gets. It holds secrets, so callers must never log it. */
export interface ResolvedCloudEnvironment {
  id: string;
  name: string;
  destinations: string[];
  variables: Record<string, string>;
}

type Actor = { workspaceId: string; userId: string };

async function findRow(client: SupabaseClient, workspaceId: string, nameOrId: string): Promise<EnvironmentRow> {
  const query = client.from("workspace_cloud_environments").select(COLUMNS).eq("workspace_id", workspaceId).is("deleted_at", null);
  const { data, error } = await (UUID.test(nameOrId) ? query.eq("id", nameOrId) : query.eq("name", nameOrId)).maybeSingle();
  if (error) throw error;
  if (!data) throw new CloudEnvironmentError("not_found", `No cloud environment named "${nameOrId.slice(0, 60)}" in this workspace.`);
  return data as EnvironmentRow;
}

async function variableNames(client: SupabaseClient, environmentIds: string[]): Promise<Map<string, Array<{ name: string; updated_at: string }>>> {
  const byEnvironment = new Map<string, Array<{ name: string; updated_at: string }>>();
  if (environmentIds.length === 0) return byEnvironment;
  const { data, error } = await client.from("workspace_cloud_environment_variables").select("cloud_environment_id, name, updated_at").in("cloud_environment_id", environmentIds).order("name");
  if (error) throw error;
  for (const row of (data ?? []) as Array<{ cloud_environment_id: string; name: string; updated_at: string }>) {
    const list = byEnvironment.get(row.cloud_environment_id) ?? [];
    list.push({ name: row.name, updated_at: row.updated_at });
    byEnvironment.set(row.cloud_environment_id, list);
  }
  return byEnvironment;
}

const view = (row: EnvironmentRow, variables: Array<{ name: string; updated_at: string }>): CloudEnvironmentView => ({
  id: row.id,
  name: row.name,
  allowed_destinations: row.allowed_destinations,
  variables,
  image: { dockerfile: row.image_dockerfile, ref: row.image_ref, build_status: row.image_build_status, build_error: row.image_build_error },
  updated_at: row.updated_at,
});

const isUniqueViolation = (error: unknown) => typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "23505";

export async function listCloudEnvironments(client: SupabaseClient, workspaceId: string): Promise<CloudEnvironmentView[]> {
  const { data, error } = await client.from("workspace_cloud_environments").select(COLUMNS).eq("workspace_id", workspaceId).is("deleted_at", null).order("name");
  if (error) throw error;
  const rows = (data ?? []) as EnvironmentRow[];
  const names = await variableNames(client, rows.map((row) => row.id));
  return rows.map((row) => view(row, names.get(row.id) ?? []));
}

export async function readCloudEnvironment(client: SupabaseClient, workspaceId: string, nameOrId: string): Promise<CloudEnvironmentView> {
  const row = await findRow(client, workspaceId, nameOrId);
  return view(row, (await variableNames(client, [row.id])).get(row.id) ?? []);
}

export async function createCloudEnvironment(client: SupabaseClient, actor: Actor, input: { name: string; destinations?: string[]; dockerfile?: string | null }): Promise<CloudEnvironmentView> {
  const { data, error } = await client
    .from("workspace_cloud_environments")
    .insert({
      workspace_id: actor.workspaceId,
      name: checkEnvironmentName(input.name),
      allowed_destinations: checkDestinations(input.destinations ?? []),
      image_dockerfile: checkDockerfile(input.dockerfile ?? null),
      created_by_user_id: actor.userId,
      updated_by_user_id: actor.userId,
    })
    .select(COLUMNS)
    .single();
  if (error) {
    if (isUniqueViolation(error)) throw new CloudEnvironmentError("name_taken", `This workspace already has a cloud environment named "${input.name}".`);
    throw error;
  }
  return view(data as EnvironmentRow, []);
}

/** Changes only the fields given. A Dockerfile of null clears it. */
export async function updateCloudEnvironment(
  client: SupabaseClient,
  actor: Actor,
  nameOrId: string,
  input: { name?: string; destinations?: string[]; dockerfile?: string | null },
): Promise<CloudEnvironmentView> {
  const row = await findRow(client, actor.workspaceId, nameOrId);
  const changes: Record<string, unknown> = { updated_by_user_id: actor.userId, updated_at: new Date().toISOString() };
  if (input.name !== undefined) changes.name = checkEnvironmentName(input.name);
  if (input.destinations !== undefined) changes.allowed_destinations = checkDestinations(input.destinations);
  if (input.dockerfile !== undefined) changes.image_dockerfile = checkDockerfile(input.dockerfile);
  const { data, error } = await client.from("workspace_cloud_environments").update(changes).eq("id", row.id).is("deleted_at", null).select(COLUMNS).maybeSingle();
  if (error) {
    if (isUniqueViolation(error)) throw new CloudEnvironmentError("name_taken", `This workspace already has a cloud environment named "${input.name}".`);
    throw error;
  }
  if (!data) throw new CloudEnvironmentError("not_found", "The cloud environment was deleted.");
  return readCloudEnvironment(client, actor.workspaceId, row.id);
}

/** Keeps the row, so a session that used it fails clearly on wake, and removes its values. */
export async function deleteCloudEnvironment(client: SupabaseClient, actor: Actor, nameOrId: string): Promise<{ id: string; name: string }> {
  const row = await findRow(client, actor.workspaceId, nameOrId);
  const { error: variablesError } = await client.from("workspace_cloud_environment_variables").delete().eq("cloud_environment_id", row.id);
  if (variablesError) throw variablesError;
  const now = new Date().toISOString();
  const { error } = await client.from("workspace_cloud_environments").update({ deleted_at: now, updated_at: now, updated_by_user_id: actor.userId }).eq("id", row.id);
  if (error) throw error;
  return { id: row.id, name: row.name };
}

/** Adds or replaces variables. Returns the names set, never their values. */
export async function setCloudEnvironmentVariables(client: SupabaseClient, actor: Actor, nameOrId: string, values: Record<string, string>): Promise<{ id: string; name: string; set: string[] }> {
  const row = await findRow(client, actor.workspaceId, nameOrId);
  const entries = Object.entries(values).map(([name, value]) => [checkVariableName(name), checkVariableValue(name, value)] as const);
  if (entries.length === 0) throw new CloudEnvironmentError("no_variables", "Give at least one variable to set.");
  const existing = new Set(((await variableNames(client, [row.id])).get(row.id) ?? []).map((v) => v.name));
  const total = new Set([...existing, ...entries.map(([name]) => name)]).size;
  if (total > MAX_VARIABLES) throw new CloudEnvironmentError("too_many_variables", `A cloud environment holds up to ${MAX_VARIABLES} variables.`);
  const now = new Date().toISOString();
  const { error } = await client.from("workspace_cloud_environment_variables").upsert(
    entries.map(([name, value]) => ({
      workspace_id: actor.workspaceId,
      cloud_environment_id: row.id,
      name,
      encrypted_value: encryptCredentialPayload(value, CURRENT_CREDENTIAL_KEY_VERSION),
      encryption_key_version: CURRENT_CREDENTIAL_KEY_VERSION,
      updated_by_user_id: actor.userId,
      updated_at: now,
    })),
    { onConflict: "cloud_environment_id,name" },
  );
  if (error) throw error;
  return { id: row.id, name: row.name, set: entries.map(([name]) => name) };
}

export async function unsetCloudEnvironmentVariables(client: SupabaseClient, actor: Actor, nameOrId: string, names: string[]): Promise<{ id: string; name: string; unset: string[] }> {
  const row = await findRow(client, actor.workspaceId, nameOrId);
  if (names.length === 0) throw new CloudEnvironmentError("no_variables", "Give at least one variable to unset.");
  const { data, error } = await client.from("workspace_cloud_environment_variables").delete().eq("cloud_environment_id", row.id).in("name", names).select("name");
  if (error) throw error;
  return { id: row.id, name: row.name, unset: ((data ?? []) as Array<{ name: string }>).map((v) => v.name) };
}

/** The id of a live environment, for a session's start to pin. */
export async function resolveCloudEnvironmentId(client: SupabaseClient, workspaceId: string, nameOrId: string): Promise<string> {
  return (await findRow(client, workspaceId, nameOrId)).id;
}

/**
 * The destinations and decrypted variables of the environment a session pinned. A deleted environment is an error,
 * never a fallback to none. The result holds secrets: never log it.
 */
export async function loadCloudEnvironmentForRun(client: SupabaseClient, workspaceId: string, id: string): Promise<ResolvedCloudEnvironment> {
  const { data, error } = await client.from("workspace_cloud_environments").select(COLUMNS).eq("workspace_id", workspaceId).eq("id", id).maybeSingle();
  if (error) throw error;
  const row = data as EnvironmentRow | null;
  if (!row || row.deleted_at) throw new CloudEnvironmentError("not_found", "The session's cloud environment was deleted.");
  const { data: variables, error: variablesError } = await client.from("workspace_cloud_environment_variables").select("name, encrypted_value, encryption_key_version").eq("cloud_environment_id", id);
  if (variablesError) throw variablesError;
  const values: Record<string, string> = {};
  for (const variable of (variables ?? []) as Array<{ name: string; encrypted_value: unknown; encryption_key_version: string }>) {
    try {
      values[variable.name] = decryptCredentialPayload(variable.encrypted_value, variable.encryption_key_version);
    } catch {
      // The decryption error can carry key details, so only the variable's name leaves here.
      throw new CloudEnvironmentError("variable_unreadable", `The value of ${variable.name} could not be read.`);
    }
  }
  return { id: row.id, name: row.name, destinations: row.allowed_destinations, variables: values };
}
