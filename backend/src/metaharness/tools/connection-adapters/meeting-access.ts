import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCaller } from "draft-core/tools";
import { CredentialError } from "../../../credentials/crypto";
import { resolveProviderCredentialById } from "../../../credentials/resolve-provider-credential";
import { recordError } from "../../../errors/record-error";
import { refuse, type ToolHandlerResult } from "../tool-registry";

const CONNECT = {
  fireflies: "draft connections connect --provider fireflies",
  granola: "draft connections connect --provider granola",
} as const;

export type MeetingProvider = keyof typeof CONNECT;

/** The caller's own API token. A workspace Granola key has no connected_by_user_id, so this never selects it. */
export async function personalMeetingToken(
  client: SupabaseClient,
  caller: ToolCaller,
  provider: MeetingProvider,
): Promise<{ ok: true; token: string } | { ok: false; result: ToolHandlerResult }> {
  if (caller.origin.kind !== "person") return { ok: false, result: refuse("meeting_requires_person", "A routine cannot search or read Fireflies or Granola. A person can.") };
  const userId = caller.onBehalfOf;
  if (!userId) return { ok: false, result: refuse("meeting_requires_person", "This needs a person's own login.") };

  const { data, error } = await client
    .from("connections")
    .select("id, credential_id, status")
    .eq("workspace_id", caller.workspaceId)
    .eq("provider", provider)
    .eq("connected_by_user_id", userId)
    .in("status", ["active", "degraded"])
    .limit(1);
  if (error) throw error;
  const connection = ((data ?? []) as Array<{ id: string; credential_id: string | null }>)[0];
  if (!connection?.credential_id) {
    const label = provider === "fireflies" ? "Fireflies" : "Granola";
    return { ok: false, result: refuse("not_connected", `Connect ${label} to search your meetings: ${CONNECT[provider]}`) };
  }

  try {
    const credential = await resolveProviderCredentialById(caller.workspaceId, provider, connection.credential_id, client);
    if (!credential.api_token) return { ok: false, result: refuse("reconnect_required", `Reconnect ${provider}: ${CONNECT[provider]}`) };
    return { ok: true, token: credential.api_token };
  } catch (cause) {
    if (cause instanceof CredentialError) return { ok: false, result: refuse("reconnect_required", `Reconnect ${provider}: ${CONNECT[provider]}`) };
    await recordError({ client, workspaceId: caller.workspaceId, operation: "execution", code: `${provider}_tool_failed`, message: `A ${provider} tool failed unexpectedly`, error: cause, connectionId: connection.id });
    throw cause;
  }
}

export function encodeToolCursor(value: object): string {
  return Buffer.from(JSON.stringify({ ...value, v: 1 }), "utf8").toString("base64url");
}

export function decodeToolCursor(value: string): Record<string, unknown> | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && parsed.v === 1 ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Moves `end` back so a UTF-8 slice never splits a character. */
function charBoundary(bytes: Buffer, end: number): number {
  let at = Math.min(end, bytes.length);
  while (at > 0 && at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at--;
  return at;
}

export function pageBytes(text: string, offset: number, maxBytes: number): { text: string; nextOffset: number | null } | null {
  const bytes = Buffer.from(text, "utf8");
  if (offset > bytes.length) return null;
  const end = charBoundary(bytes, Math.min(offset + maxBytes, bytes.length));
  return { text: bytes.subarray(offset, end).toString("utf8"), nextOffset: end < bytes.length ? end : null };
}

export function isoDate(value: string): string | null {
  const dated = value.includes("T") ? value : `${value}T00:00:00.000Z`;
  return Number.isNaN(new Date(dated).getTime()) ? null : dated;
}
