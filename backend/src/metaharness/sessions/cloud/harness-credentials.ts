import type { SupabaseClient } from "@supabase/supabase-js";
import { claudeCredentialRules } from "draft-core/harnesses/claude/credential";
import type { CredentialRules } from "draft-core/harnesses/types";
import { CredentialError } from "../../../credentials/crypto";
import type { resolveCredential as resolveHarnessCredential } from "../../../credentials/harness-credential";
import { reportCredentialFailure } from "../../../notify/senders/product/credential-attention";

/** What a cloud session needs from a harness's workspace login. Start and wake read this and never name a harness. */
interface CloudCredentialSupport {
  rules: CredentialRules;
  /** The name the sandbox receives the secret under. */
  envVar: string;
  /** The code of a start or wake refused because the workspace has no usable login. */
  notConnectedCode: string;
  /** The code of a failed read of the login. */
  failedCode: string;
}

const SUPPORT: Readonly<Record<string, CloudCredentialSupport>> = {
  claude: { rules: claudeCredentialRules, envVar: "CLAUDE_CODE_OAUTH_TOKEN", notConnectedCode: "claude_not_connected", failedCode: "claude_credential_failed" },
};

/** True when a cloud session can use the workspace's login for this harness. */
export const cloudCredentialSupported = (harness: string): boolean => harness in SUPPORT;

export type CloudCredentialReservation =
  | { ok: true; envVar: string; secret: string }
  | { ok: false; kind: "unsupported" }
  | { ok: false; kind: "not_connected" | "failed"; code: string; message: string; cause: unknown };

/**
 * Reads the workspace's login for a harness before a cloud session's machine starts. A missing, revoked or expired login
 * is told to whoever saved it. The secret goes only into the sandbox environment, so callers must never log it.
 */
export async function reserveCloudCredential(
  client: SupabaseClient,
  workspaceId: string,
  harness: string,
  resolve: typeof resolveHarnessCredential,
): Promise<CloudCredentialReservation> {
  const support = SUPPORT[harness];
  if (!support) return { ok: false, kind: "unsupported" };
  try {
    const { secret } = await resolve(client, workspaceId, support.rules);
    return { ok: true, envVar: support.envVar, secret };
  } catch (cause) {
    if (cause instanceof CredentialError) {
      await reportCredentialFailure(client, workspaceId, cause);
      return { ok: false, kind: "not_connected", code: support.notConnectedCode, message: `The workspace has no usable ${support.rules.label}`, cause };
    }
    return { ok: false, kind: "failed", code: support.failedCode, message: `Reading the workspace's ${support.rules.label} failed`, cause };
  }
}
