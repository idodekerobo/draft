import type { SupabaseClient } from "@supabase/supabase-js";
import type { CredentialRules } from "draft-core/harnesses/types";
import { recordError } from "../errors/record-error";
import { clearCredentialAttention } from "../notify/senders/product/credential-attention";
import { claudeCredentialRules } from "draft-core/harnesses/claude/credential";
import { CURRENT_CREDENTIAL_KEY_VERSION, CredentialError, decryptCredentialPayload, encryptCredentialPayload } from "./crypto";

/** The columns of a credentials row that the status check and the decrypt need. */
export interface CredentialSecretRow {
  id: string;
  workspace_id?: string;
  status: string;
  expires_at: string | null;
  encrypted_payload: unknown;
  encryption_key_version: string;
}

const SECRET_COLUMNS = "id, status, expires_at, encrypted_payload, encryption_key_version";

/** The secret of a credentials row. Throws a `CredentialError` when the row is revoked, expired or not active. */
export function secretFromRow(row: CredentialSecretRow, name: string): string {
  if (row.status === "revoked") throw new CredentialError(`${name} ${row.id} has been revoked`, "revoked", row.id);
  if (row.status === "expired" || (row.expires_at !== null && new Date(row.expires_at).getTime() <= Date.now())) {
    throw new CredentialError(`${name} ${row.id} has expired`, "expired", row.id);
  }
  if (row.status !== "active") throw new CredentialError(`${name} ${row.id} has unexpected status "${row.status}"`, "missing", row.id);
  try {
    return decryptCredentialPayload(row.encrypted_payload, row.encryption_key_version);
  } catch (cause) {
    if (cause instanceof CredentialError && !cause.credentialId) cause.credentialId = row.id;
    throw cause;
  }
}

async function loadRow(client: SupabaseClient, workspaceId: string, rules: CredentialRules): Promise<CredentialSecretRow | null> {
  const { data, error } = await client.from("credentials").select(SECRET_COLUMNS).eq("workspace_id", workspaceId).eq("provider", rules.provider).maybeSingle();
  if (error) throw error;
  return data as CredentialSecretRow | null;
}

/** The status of the workspace's login for this harness, or null when it has none. */
export async function credentialStatus(client: SupabaseClient, workspaceId: string, rules: CredentialRules): Promise<string | null> {
  return (await loadRow(client, workspaceId, rules))?.status ?? null;
}

/** The id of the workspace's login for this harness, whatever its status, or null when it has none. */
export async function credentialIdOf(client: SupabaseClient, workspaceId: string, rules: CredentialRules): Promise<string | null> {
  const { data, error } = await client.from("credentials").select("id").eq("workspace_id", workspaceId).eq("provider", rules.provider).maybeSingle();
  if (error) throw error;
  return (data as { id: string } | null)?.id ?? null;
}

/** Saves the login for the workspace in one statement, so two saves at once leave one row. Returns the credential id and makes `userId` its owner. */
export async function saveCredential(client: SupabaseClient, workspaceId: string, rules: CredentialRules, secret: string, userId: string): Promise<string> {
  const encrypted = encryptCredentialPayload(secret, CURRENT_CREDENTIAL_KEY_VERSION);
  const { data, error } = await client.rpc("save_harness_credential", {
    p_workspace_id: workspaceId,
    p_provider: rules.provider,
    p_encrypted_payload: encrypted,
    p_key_version: CURRENT_CREDENTIAL_KEY_VERSION,
    p_user_id: userId,
  });
  if (error || typeof data !== "string") throw error ?? new Error("credential save returned no id");
  // A stale "login stopped working" notice must not outlive the fix, but a failure to close it must not fail the save.
  await clearCredentialAttention(client, workspaceId, data).catch((cause) =>
    recordError({ client, workspaceId, operation: "auth", code: "credential_notice_clear_failed", message: "Closing the login notice failed", detail: { credentialId: data }, error: cause }),
  );
  return data;
}

/** Reads the workspace's login. Throws a `CredentialError` when it is missing, revoked or expired. */
export async function resolveCredential(client: SupabaseClient, workspaceId: string, rules: CredentialRules): Promise<{ credentialId: string; secret: string }> {
  const row = await loadRow(client, workspaceId, rules);
  if (!row) throw new CredentialError(`Workspace ${workspaceId} has no ${rules.label}`, "missing");
  return { credentialId: row.id, secret: secretFromRow(row, rules.label) };
}

/** Reads the workspace's login for model calls made by Draft itself, such as Home. Throws a `CredentialError` when it is missing, revoked or expired. */
export const resolveModelCredential = (client: SupabaseClient, workspaceId: string): Promise<{ credentialId: string; secret: string }> =>
  resolveCredential(client, workspaceId, claudeCredentialRules);

/** `stale`: the run no longer holds the lease or a newer checkpoint is kept, so the login was not written. */
export type RefreshedLoginOutcome = "saved" | "unchanged" | "stale";

/**
 * Keeps the login a run sent back when the harness refreshed it. Only the run that holds the lease may write, and only with
 * a revision newer than the one kept, so a late or repeated write cannot replace a newer login. A file that is unreadable or
 * unchanged is ignored.
 */
export async function saveRefreshedForRun(
  client: SupabaseClient,
  workspaceId: string,
  rules: CredentialRules,
  runId: string,
  revision: number,
  sentBack: unknown,
): Promise<RefreshedLoginOutcome> {
  const secret = rules.validate(sentBack);
  if (!secret) return "unchanged";
  const current = await resolveCredential(client, workspaceId, rules);
  if (!rules.changedDuringRun(current.secret, secret)) return "unchanged";
  const { data, error } = await client.rpc("save_refreshed_credential", {
    p_credential_id: current.credentialId,
    p_workspace_id: workspaceId,
    p_run_id: runId,
    p_revision: revision,
    p_encrypted_payload: encryptCredentialPayload(secret, CURRENT_CREDENTIAL_KEY_VERSION),
    p_key_version: CURRENT_CREDENTIAL_KEY_VERSION,
  });
  if (error) throw error;
  return data === "saved" ? "saved" : "stale";
}

function leaseTtl(rules: CredentialRules): string {
  if (!rules.lease) throw new Error(`The ${rules.label} has no lease`);
  return rules.lease.ttl;
}

/** True when this run now holds the login's lease. False when another run holds it. */
export async function acquireLease(client: SupabaseClient, rules: CredentialRules, credentialId: string, workspaceId: string, runId: string): Promise<boolean> {
  const { data, error } = await client.rpc("acquire_credential_lease", { p_credential_id: credentialId, p_workspace_id: workspaceId, p_run_id: runId, p_ttl: leaseTtl(rules) });
  if (error) throw error;
  return data === true;
}

export async function releaseLease(client: SupabaseClient, credentialId: string, runId: string): Promise<void> {
  const { error } = await client.rpc("release_credential_lease", { p_credential_id: credentialId, p_run_id: runId });
  if (error) throw error;
}

/** Ends this run's lease on the workspace's login. Does nothing when the workspace has no login or the run does not hold the lease. */
export async function releaseLeaseForRun(client: SupabaseClient, workspaceId: string, rules: CredentialRules, runId: string): Promise<void> {
  const row = await loadRow(client, workspaceId, rules);
  if (row) await releaseLease(client, row.id, runId);
}
