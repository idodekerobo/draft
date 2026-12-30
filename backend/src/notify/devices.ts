import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApnsDevice } from "./outbound/channels/push/apns";

/** A token names one install, so registering it again moves it to this person. */
export async function registerDevice(client: SupabaseClient, userId: string, device: ApnsDevice): Promise<void> {
  const { error } = await client.from("devices").upsert(
    { user_id: userId, platform: "ios", token: device.token, app_id: device.app_id, apns_environment: device.apns_environment, last_seen_at: new Date().toISOString() },
    { onConflict: "token" },
  );
  if (error) throw error;
}

export async function removeDevice(client: SupabaseClient, userId: string, token: string): Promise<void> {
  const { error } = await client.from("devices").delete().eq("user_id", userId).eq("token", token);
  if (error) throw error;
}

export async function userDevices(client: SupabaseClient, userId: string): Promise<ApnsDevice[]> {
  const { data, error } = await client.from("devices").select("token, app_id, apns_environment").eq("user_id", userId);
  if (error) throw error;
  return (data ?? []) as ApnsDevice[];
}
