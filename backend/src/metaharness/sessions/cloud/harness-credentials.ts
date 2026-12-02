import type { SupabaseClient } from "@supabase/supabase-js";
import { claudeCredentialRules } from "draft-core/harnesses/claude/credential";
import { codexCredentialRules } from "draft-core/harnesses/codex/credential";
import type { CredentialRules } from "draft-core/harnesses/types";
import { CredentialError } from "../../../credentials/crypto";
import { acquireLease, credentialIdOf, releaseLease, saveRefreshedForRun, type RefreshedLoginOutcome, type resolveCredential as resolveHarnessCredential } from "../../../credentials/harness-credential";
import { notifyCredentialAttention, reportCredentialFailure } from "../../../notify/senders/product/credential-attention";

/** What a cloud session needs from a harness's workspace login. Start and wake read this and never name a harness. */
interface CloudCredentialSupport {
  rules: CredentialRules;
  /** The name the sandbox receives the secret under. */
  envVar: string;
  /** The code of a start or wake refused because the workspace has no usable login. */
  notConnectedCode: string;
  /** The code of a failed read of the login. */
  failedCode: string;
  /** Only the person who saved the login may start a session on it. Lifted once sharing it is settled. */
  ownerOnly?: boolean;
  /** The environment variable that turns this harness on. Unset means always on. */
  enabledBy?: string;
}

const SUPPORT: Readonly<Record<string, CloudCredentialSupport>> = {
  claude: { rules: claudeCredentialRules, envVar: "CLAUDE_CODE_OAUTH_TOKEN", notConnectedCode: "claude_not_connected", failedCode: "claude_credential_failed" },
  codex: { rules: codexCredentialRules, envVar: "CODEX_AUTH_JSON", notConnectedCode: "codex_not_connected", failedCode: "codex_credential_failed", ownerOnly: true, enabledBy: "DRAFT_CODEX_CLOUD_SESSIONS" },
};

/** True when a cloud session can use the workspace's login for this harness. */
export function cloudCredentialSupported(harness: string): boolean {
  const support = SUPPORT[harness];
  return !!support && (!support.enabledBy || process.env[support.enabledBy] === "on");
}

export type CloudCredentialReservation =
  | { ok: true; envVar: string; secret: string }
  | { ok: false; kind: "unsupported" }
  | { ok: false; kind: "busy"; code: "login_in_use"; message: string; cause: unknown }
  | { ok: false; kind: "owner_only"; code: "login_owner_only"; message: string; cause: unknown }
  | { ok: false; kind: "not_connected" | "failed"; code: string; message: string; cause: unknown };

/**
 * Reads the workspace's login for a harness before a cloud session's machine starts, and takes its lease for the run when the
 * harness needs one. A missing, revoked or expired login is told to whoever saved it. The secret goes only into the sandbox
 * environment, so callers must never log it.
 */
export async function reserveCloudCredential(
  client: SupabaseClient,
  workspaceId: string,
  harness: string,
  runId: string,
  requesterUserId: string,
  resolve: typeof resolveHarnessCredential,
): Promise<CloudCredentialReservation> {
  const support = SUPPORT[harness];
  if (!support || !cloudCredentialSupported(harness)) return { ok: false, kind: "unsupported" };
  try {
    const { credentialId, secret } = await resolve(client, workspaceId, support.rules);
    if (support.ownerOnly) {
      const { data, error } = await client.from("credentials").select("created_by_user_id").eq("id", credentialId).maybeSingle();
      if (error) throw error;
      if ((data as { created_by_user_id: string | null } | null)?.created_by_user_id !== requesterUserId) {
        const message = `Only the person who saved the workspace's ${support.rules.label} can start a session on it`;
        return { ok: false, kind: "owner_only", code: "login_owner_only", message, cause: new Error(message) };
      }
    }
    if (support.rules.lease && !(await acquireLease(client, support.rules, credentialId, workspaceId, runId))) {
      const message = `The workspace's ${support.rules.label} is in use by another run`;
      return { ok: false, kind: "busy", code: "login_in_use", message, cause: new Error(message) };
    }
    return { ok: true, envVar: support.envVar, secret };
  } catch (cause) {
    if (cause instanceof CredentialError) {
      await reportCredentialFailure(client, workspaceId, cause);
      return { ok: false, kind: "not_connected", code: support.notConnectedCode, message: `The workspace has no usable ${support.rules.label}`, cause };
    }
    return { ok: false, kind: "failed", code: support.failedCode, message: `Reading the workspace's ${support.rules.label} failed`, cause };
  }
}

/** Gives the lease back after a start or wake that did not go on. A run that was never created has no row to finish, so this is explicit. */
export async function releaseCloudCredential(client: SupabaseClient, workspaceId: string, harness: string, runId: string): Promise<void> {
  const support = SUPPORT[harness];
  if (!support?.rules.lease) return;
  const credentialId = await credentialIdOf(client, workspaceId, support.rules);
  if (credentialId) await releaseLease(client, credentialId, runId);
}

/**
 * Extends the run's lease. `lost` means another run holds the login now, so this run must stop using it.
 * `none` means the harness has no lease or the workspace has no login.
 */
export async function renewCloudLease(client: SupabaseClient, workspaceId: string, harness: string, runId: string): Promise<"renewed" | "lost" | "none"> {
  const support = SUPPORT[harness];
  if (!support?.rules.lease) return "none";
  const credentialId = await credentialIdOf(client, workspaceId, support.rules);
  if (!credentialId) return "none";
  return (await acquireLease(client, support.rules, credentialId, workspaceId, runId)) ? "renewed" : "lost";
}

/**
 * Keeps a login the harness refreshed while the run was going. Only the lease holder may write, and only a newer revision
 * than the last kept, so a late or repeated checkpoint is `stale` and changes nothing. `none`: the harness has no lease.
 */
export async function checkpointCloudLogin(
  client: SupabaseClient,
  workspaceId: string,
  harness: string,
  runId: string,
  revision: number,
  login: unknown,
): Promise<RefreshedLoginOutcome | "none"> {
  const support = SUPPORT[harness];
  if (!support?.rules.lease) return "none";
  return saveRefreshedForRun(client, workspaceId, support.rules, runId, revision, login);
}

/**
 * A running cloud session says its harness login stopped working. When this run holds the login's lease, the login is
 * marked expired and whoever saved it is told, so no wake or start uses it until it is saved again. Queued messages wait.
 * A run that does not hold the lease says nothing about the login now. Returns true when the login was marked.
 */
export async function failCloudLogin(client: SupabaseClient, workspaceId: string, harness: string, runId: string): Promise<boolean> {
  const support = SUPPORT[harness];
  if (!support?.rules.lease) return false;
  const credentialId = await credentialIdOf(client, workspaceId, support.rules);
  if (!credentialId) return false;
  const { data, error } = await client.from("credentials").update({ status: "expired" })
    .eq("id", credentialId).eq("workspace_id", workspaceId).eq("lease_run_id", runId).eq("status", "active").select("id");
  if (error) throw error;
  if (!data || data.length === 0) return false;
  const { defaultChannels } = await import("../../../notify/outbound/delivery/send");
  await notifyCredentialAttention(client, defaultChannels(client), workspaceId, credentialId);
  return true;
}
