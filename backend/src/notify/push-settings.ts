import type { SupabaseClient } from "@supabase/supabase-js";
import { pushSettingsFrom, type PushSettings } from "draft-core/push";

async function stored(client: SupabaseClient, userId: string): Promise<Record<string, unknown>> {
  const { data, error } = await client.from("users").select("push_settings").eq("id", userId).single<{ push_settings: Record<string, unknown> | null }>();
  if (error) throw error;
  return data.push_settings ?? {};
}

export const readPushSettings = async (client: SupabaseClient, userId: string): Promise<PushSettings> => pushSettingsFrom(await stored(client, userId));

/** Saves only what changed, so a switch the person never touched keeps following the default. */
export async function updatePushSettings(client: SupabaseClient, userId: string, changes: Partial<PushSettings>): Promise<PushSettings> {
  const next = { ...(await stored(client, userId)), ...changes };
  const { error } = await client.from("users").update({ push_settings: next }).eq("id", userId);
  if (error) throw error;
  return pushSettingsFrom(next);
}
