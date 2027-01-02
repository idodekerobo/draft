import type { SupabaseClient } from "@supabase/supabase-js";
import { ALWAYS_ALLOWED_HOSTS, BUILT_IN_TOOLS } from "./built-ins";
import { CURRENT_CREDENTIAL_KEY_VERSION, decryptCredentialPayload, encryptCredentialPayload } from "../credentials/crypto";
import { recordError } from "../errors/record-error";
import { CloudEnvironmentError, MAX_SECRETS, checkDestinations, checkPackages, checkSecretName, checkSecretValue, checkSetupScript } from "./validate";

const ENVIRONMENTS = "workspace_cloud_environments";
const SECRETS = "workspace_cloud_secrets";
const CHANGES = "workspace_cloud_environment_changes";

/** Who is changing the environment. `byAgent` is true for a change an agent made for them. */
export interface CloudActor {
  workspaceId: string;
  userId: string;
  byAgent: boolean;
}

export interface CloudEnvironmentChange {
  changed_by_user_id: string | null;
  by_agent: boolean;
  summary: string;
  previous_setup_script: string | null;
  previous_destinations: string[] | null;
  previous_packages: string[] | null;
  created_at: string;
}

/** What a tool or page reads. It never holds a secret's value. */
export interface CloudEnvironmentView {
  setup_script: string;
  allowed_destinations: string[];
  system_packages: string[];
  /** What every sandbox has already, so nobody adds it again. */
  built_in: { tools: readonly string[]; hosts: readonly string[] };
  secrets: Array<{ name: string; updated_at: string }>;
  updated_at: string | null;
}

/** What a sandbox gets. It holds secrets, so callers must never log it. */
export interface SandboxEnvironment {
  setupScript: string;
  destinations: string[];
  packages: string[];
  secrets: Record<string, string>;
}

async function environmentRow(client: SupabaseClient, workspaceId: string) {
  const { data, error } = await client.from(ENVIRONMENTS).select("setup_script, allowed_destinations, system_packages, updated_at").eq("workspace_id", workspaceId).maybeSingle();
  if (error) throw error;
  return data as { setup_script: string; allowed_destinations: string[]; system_packages: string[] | null; updated_at: string } | null;
}

async function secretNames(client: SupabaseClient, workspaceId: string) {
  const { data, error } = await client.from(SECRETS).select("name, updated_at").eq("workspace_id", workspaceId).order("name");
  if (error) throw error;
  return (data ?? []) as Array<{ name: string; updated_at: string }>;
}

export async function readCloudEnvironment(client: SupabaseClient, workspaceId: string): Promise<CloudEnvironmentView> {
  const [row, secrets] = await Promise.all([environmentRow(client, workspaceId), secretNames(client, workspaceId)]);
  return {
    setup_script: row?.setup_script ?? "",
    allowed_destinations: row?.allowed_destinations ?? [],
    system_packages: row?.system_packages ?? [],
    built_in: { tools: BUILT_IN_TOOLS, hosts: ALWAYS_ALLOWED_HOSTS },
    secrets: secrets.map(({ name, updated_at }) => ({ name, updated_at })),
    updated_at: row?.updated_at ?? null,
  };
}

export async function listCloudEnvironmentChanges(client: SupabaseClient, workspaceId: string, limit = 20): Promise<CloudEnvironmentChange[]> {
  const { data, error } = await client
    .from(CHANGES)
    .select("changed_by_user_id, by_agent, summary, previous_setup_script, previous_destinations, previous_packages, created_at")
    .eq("workspace_id", workspaceId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as CloudEnvironmentChange[];
}

async function recordChange(client: SupabaseClient, actor: CloudActor, summary: string, previous?: { setup_script: string; allowed_destinations: string[]; system_packages: string[] }): Promise<void> {
  const { error } = await client.from(CHANGES).insert({
    workspace_id: actor.workspaceId,
    changed_by_user_id: actor.userId,
    by_agent: actor.byAgent,
    summary,
    previous_setup_script: previous?.setup_script ?? null,
    previous_destinations: previous?.allowed_destinations ?? null,
    previous_packages: previous?.system_packages ?? null,
  });
  // The change itself is made, so a lost history row must not turn it into a failure.
  if (error) await recordError({ client, workspaceId: actor.workspaceId, operation: "session", code: "cloud_environment_history_failed", message: "Writing the history of a cloud environment change failed", error });
}

/** Changes only the fields given. */
export async function updateCloudEnvironment(client: SupabaseClient, actor: CloudActor, input: { setupScript?: string; destinations?: string[]; packages?: string[] }): Promise<CloudEnvironmentView> {
  const before = await environmentRow(client, actor.workspaceId);
  const previous = { setup_script: before?.setup_script ?? "", allowed_destinations: before?.allowed_destinations ?? [], system_packages: before?.system_packages ?? [] };
  const next = {
    setup_script: input.setupScript === undefined ? previous.setup_script : checkSetupScript(input.setupScript),
    allowed_destinations: input.destinations === undefined ? previous.allowed_destinations : checkDestinations(input.destinations),
    system_packages: input.packages === undefined ? previous.system_packages : checkPackages(input.packages),
  };
  const changed = [
    ...(next.setup_script !== previous.setup_script ? ["setup script"] : []),
    ...(next.allowed_destinations.join() !== previous.allowed_destinations.join() ? ["allowed hosts"] : []),
    ...(next.system_packages.join() !== previous.system_packages.join() ? ["system packages"] : []),
  ];
  if (changed.length === 0) return readCloudEnvironment(client, actor.workspaceId);
  const { error } = await client.from(ENVIRONMENTS).upsert({ workspace_id: actor.workspaceId, ...next, updated_by_user_id: actor.userId, updated_at: new Date().toISOString() }, { onConflict: "workspace_id" });
  if (error) throw error;
  await recordChange(client, actor, `Changed the ${changed.join(" and ")}`, previous);
  return readCloudEnvironment(client, actor.workspaceId);
}

/** Adds or replaces secrets. Returns the names set, never their values. */
export async function setCloudSecrets(client: SupabaseClient, actor: CloudActor, values: Record<string, string>): Promise<{ set: string[] }> {
  const entries = Object.entries(values).map(([name, value]) => [checkSecretName(name), checkSecretValue(name, value)] as const);
  if (entries.length === 0) throw new CloudEnvironmentError("no_secrets", "Give at least one secret to set.");
  const names = entries.map(([name]) => name);
  const existing = (await secretNames(client, actor.workspaceId)).map((secret) => secret.name);
  if (new Set([...existing, ...names]).size > MAX_SECRETS) throw new CloudEnvironmentError("too_many_secrets", `A cloud environment holds up to ${MAX_SECRETS} secrets.`);
  const now = new Date().toISOString();
  const { error } = await client.from(SECRETS).upsert(
    entries.map(([name, value]) => ({
      workspace_id: actor.workspaceId,
      name,
      encrypted_value: encryptCredentialPayload(value, CURRENT_CREDENTIAL_KEY_VERSION),
      encryption_key_version: CURRENT_CREDENTIAL_KEY_VERSION,
      updated_by_user_id: actor.userId,
      updated_at: now,
    })),
    { onConflict: "workspace_id,name" },
  );
  if (error) throw error;
  await recordChange(client, actor, `Set ${names.join(", ")}`);
  return { set: names };
}

export async function unsetCloudSecrets(client: SupabaseClient, actor: CloudActor, names: string[]): Promise<{ unset: string[] }> {
  if (names.length === 0) throw new CloudEnvironmentError("no_secrets", "Give at least one secret to remove.");
  const { data, error } = await client.from(SECRETS).delete().eq("workspace_id", actor.workspaceId).in("name", names).select("name");
  if (error) throw error;
  const unset = ((data ?? []) as Array<{ name: string }>).map((secret) => secret.name);
  if (unset.length) await recordChange(client, actor, `Removed ${unset.join(", ")}`);
  return { unset };
}

type EncryptedSecret = { name: string; encrypted_value: unknown; encryption_key_version: string };

/** One secret's value, for a member to see in Settings. No agent tool calls this. */
export async function revealCloudSecret(client: SupabaseClient, workspaceId: string, name: string): Promise<string> {
  const { data, error } = await client.from(SECRETS).select("name, encrypted_value, encryption_key_version").eq("workspace_id", workspaceId).eq("name", name).maybeSingle();
  if (error) throw error;
  if (!data) throw new CloudEnvironmentError("not_found", `No secret named "${name.slice(0, 60)}".`);
  return decrypt(data as EncryptedSecret);
}

function decrypt(secret: EncryptedSecret): string {
  try {
    return decryptCredentialPayload(secret.encrypted_value, secret.encryption_key_version);
  } catch {
    // The decryption error can carry key details, so only the secret's name leaves here.
    throw new CloudEnvironmentError("secret_unreadable", `The value of ${secret.name} could not be read.`);
  }
}

/** What a workspace's sandboxes get, or null when it has configured nothing. The result holds secrets: never log it. */
export async function loadSandboxEnvironment(client: SupabaseClient, workspaceId: string): Promise<SandboxEnvironment | null> {
  const [row, encrypted] = await Promise.all([
    environmentRow(client, workspaceId),
    client.from(SECRETS).select("name, encrypted_value, encryption_key_version").eq("workspace_id", workspaceId),
  ]);
  if (encrypted.error) throw encrypted.error;
  const packages = row?.system_packages ?? [];
  const secrets = Object.fromEntries(((encrypted.data ?? []) as EncryptedSecret[]).map((secret) => [secret.name, decrypt(secret)]));
  const setupScript = row?.setup_script ?? "";
  const destinations = row?.allowed_destinations ?? [];
  if (!setupScript.trim() && destinations.length === 0 && packages.length === 0 && Object.keys(secrets).length === 0) return null;
  return { setupScript, destinations, packages, secrets };
}

/** The variables a sandbox's environment carries a cloud environment in. The values are secrets. */
export function sandboxEnvironmentVars(environment: SandboxEnvironment | null): Record<string, string> {
  if (!environment) return {};
  return {
    ...(Object.keys(environment.secrets).length ? { DRAFT_CLOUD_ENV_VARS: JSON.stringify(environment.secrets) } : {}),
    ...(environment.destinations.length ? { DRAFT_EGRESS_DESTINATIONS: environment.destinations.join(",") } : {}),
    ...(environment.packages.length ? { DRAFT_SYSTEM_PACKAGES: environment.packages.join(",") } : {}),
    ...(environment.setupScript.trim() ? { DRAFT_SETUP_SCRIPT: environment.setupScript } : {}),
  };
}
