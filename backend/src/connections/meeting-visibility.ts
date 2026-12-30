import type { SupabaseClient } from "@supabase/supabase-js";
import type { SourceItemType } from "../types/enums";

const MEETING_ITEM_TYPES: SourceItemType[] = ["meeting_transcript", "meeting_notes"];

export async function meetingsArePublic(client: SupabaseClient, workspaceId: string): Promise<boolean> {
  const { data, error } = await client.from("workspaces").select("meetings_public").eq("id", workspaceId).maybeSingle();
  if (error) throw error;
  return (data as { meetings_public?: boolean } | null)?.meetings_public === true;
}

/** Saves the workspace's choice. Turning it off changes only meetings that arrive later. */
export async function setMeetingsPublic(client: SupabaseClient, workspaceId: string, input: { public: boolean; includePast: boolean }): Promise<void> {
  const { error } = await client.from("workspaces").update({ meetings_public: input.public }).eq("id", workspaceId);
  if (error) throw error;
  if (!input.public || !input.includePast) return;
  const { error: pastError } = await client.from("source_items").update({ visibility: "shared", owner_user_id: null })
    .eq("workspace_id", workspaceId).eq("visibility", "private").in("item_type", MEETING_ITEM_TYPES);
  if (pastError) throw pastError;
}
