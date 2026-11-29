import { createHash } from "node:crypto";
import { validateSessionMessage } from "draft-core/live-sessions";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { SessionRow } from "../../../types/tables";

export const isStartId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export function startFingerprint(intent: Record<string, unknown>, text: string): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
    return value;
  };
  return createHash("sha256").update(JSON.stringify(canonical({ ...intent, text }))).digest("hex");
}

export async function createSessionAndQueueFirstMessage(client: SupabaseClient, fields: Record<string, unknown>, text: string | null, fingerprint: string): Promise<{ session: SessionRow; created: boolean }> {
  const checked = text === null ? { ok: true as const, text: null } : validateSessionMessage(text);
  if (!checked.ok) throw new Error(checked.error);
  const { data, error } = await client.rpc("create_interactive_session", {
    p_session: fields, p_first_message: checked.text, p_fingerprint: fingerprint,
  });
  if (error) throw new Error(error.message);
  return data as { session: SessionRow; created: boolean };
}

export async function existingSessionStart(client: SupabaseClient, id: string, workspaceId: string, ownerId: string, fingerprint: string): Promise<SessionRow | null> {
  const { data, error } = await client.from("sessions").select("*").eq("id", id).maybeSingle<SessionRow>();
  if (error) throw new Error("session_lookup_failed");
  if (!data) return null;
  if (data.workspace_id !== workspaceId || data.owner_user_id !== ownerId || data.deleted_at || data.start_request?.fingerprint !== fingerprint) throw new Error("start_request_conflict");
  return data;
}
