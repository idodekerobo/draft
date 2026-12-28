import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CreatedRoomWebhook, RoomWebhookSummary } from "draft-core/rooms";
import { apiBaseUrl } from "../config";
import { RoomError } from "./service";

export const ROOM_WEBHOOK_POSTS_PER_MINUTE = 30;

export interface VerifiedRoomWebhook {
  id: string;
  workspaceId: string;
  roomId: string;
  name: string;
}

// A fast hash is enough: the secret is 32 random bytes, so it cannot be guessed.
const sha256 = (secret: string): Buffer => createHash("sha256").update(secret).digest();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const webhookUrl = (id: string): string => `${apiBaseUrl().replace(/\/$/, "")}/webhooks/rooms/${id}`;

// The app, the agent tools and the script all make, list and revoke through these. With a workspaceId they see only its
// webhooks; the caller has already checked that the person belongs to it.

/** The channels a webhook can post into. */
export async function listWebhookChannels(client: SupabaseClient, workspaceId: string): Promise<Array<{ id: string; name: string }>> {
  const { data, error } = await client.from("rooms").select("id, name").eq("workspace_id", workspaceId).eq("kind", "channel").is("archived_at", null).order("name");
  if (error) throw error;
  return data as Array<{ id: string; name: string }>;
}

export async function listRoomWebhooks(client: SupabaseClient, workspaceId: string): Promise<RoomWebhookSummary[]> {
  const { data, error } = await client.from("room_webhooks")
    .select("id, name, room_id, created_at, last_used_at, rooms(name), users(display_name)")
    .eq("workspace_id", workspaceId).is("revoked_at", null).order("created_at");
  if (error) throw error;
  type Row = { id: string; name: string; room_id: string; created_at: string; last_used_at: string | null; rooms: { name: string }; users: { display_name: string | null } | null };
  return (data as unknown as Row[]).map((row) => ({
    id: row.id, name: row.name, roomId: row.room_id, channel: row.rooms.name, url: webhookUrl(row.id),
    createdBy: row.users?.display_name ?? null, createdAt: row.created_at, lastUsedAt: row.last_used_at,
  }));
}

/** The secret is returned here and nowhere else. */
export async function createRoomWebhook(client: SupabaseClient, input: { workspaceId?: string; roomId: string; name: string; createdByUserId: string | null }): Promise<CreatedRoomWebhook> {
  const room = await client.from("rooms").select("workspace_id, kind, name, archived_at").eq("id", input.roomId)
    .maybeSingle<{ workspace_id: string; kind: string; name: string; archived_at: string | null }>();
  if (room.error) throw room.error;
  // Only a channel takes a message that acts for no one.
  if (!room.data || room.data.kind !== "channel" || (input.workspaceId && room.data.workspace_id !== input.workspaceId)) throw new RoomError("room_not_found");
  if (room.data.archived_at) throw new RoomError("room_archived");
  const name = input.name.trim();
  const secret = `draft_whs_${randomBytes(32).toString("base64url")}`;
  const { data, error } = await client.from("room_webhooks")
    .insert({ workspace_id: room.data.workspace_id, room_id: input.roomId, name, secret_hash: sha256(secret).toString("hex"), created_by_user_id: input.createdByUserId })
    .select("id").single<{ id: string }>();
  if (error) throw error;
  return { id: data.id, name, channel: room.data.name, url: webhookUrl(data.id), secret };
}

/** The webhook, or null when the id is unknown, the secret is wrong or it was revoked. */
export async function verifyRoomWebhook(client: SupabaseClient, id: string, secret: string): Promise<VerifiedRoomWebhook | null> {
  if (!UUID.test(id) || !secret) return null;
  const { data, error } = await client.from("room_webhooks").select("id, workspace_id, room_id, name, secret_hash")
    .eq("id", id).is("revoked_at", null)
    .maybeSingle<{ id: string; workspace_id: string; room_id: string; name: string; secret_hash: string }>();
  if (error) throw error;
  if (!data) return null;
  const stored = Buffer.from(data.secret_hash, "hex");
  const given = sha256(secret);
  if (stored.length !== given.length || !timingSafeEqual(stored, given)) return null;
  return { id: data.id, workspaceId: data.workspace_id, roomId: data.room_id, name: data.name };
}

/** Parallel requests can pass the limit slightly. */
export async function roomWebhookIsRateLimited(client: SupabaseClient, webhook: VerifiedRoomWebhook): Promise<boolean> {
  const { count, error } = await client.from("room_messages").select("id", { count: "exact", head: true })
    .eq("room_id", webhook.roomId).eq("metadata->>webhookId", webhook.id).gt("created_at", new Date(Date.now() - 60_000).toISOString());
  if (error) throw error;
  return (count ?? 0) >= ROOM_WEBHOOK_POSTS_PER_MINUTE;
}

export async function markRoomWebhookUsed(client: SupabaseClient, id: string): Promise<void> {
  const { error } = await client.from("room_webhooks").update({ last_used_at: new Date().toISOString() }).eq("id", id);
  if (error) throw error;
}

export async function revokeRoomWebhook(client: SupabaseClient, id: string, workspaceId?: string): Promise<void> {
  let query = client.from("room_webhooks").update({ revoked_at: new Date().toISOString() }).eq("id", id).is("revoked_at", null);
  if (workspaceId) query = query.eq("workspace_id", workspaceId);
  const { data, error } = await query.select("id");
  if (error) throw error;
  if (!data.length) throw new RoomError("webhook_not_found");
}
