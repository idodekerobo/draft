import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { loadConfig } from "../../../config";
import { generateInviteToken } from "../../../auth/generate-token";
import { defineTool, refuse } from "../tool-registry";
import { requireUser } from "./shared";

const INVITE_TTL_MS = 30 * 86_400_000;

export function createWorkspaceTools(client: SupabaseClient) {
  return [defineTool({
    name: "workspace.invite_link", mcp: true, allowedOrigins: ["person"],
    input: z.object({}),
    description: "Get the current workspace invite link, creating one if needed. The active link is reused and expires after 30 days. Share it only with a teammate the person has approved.",
    handler: async ({ caller }) => {
      const user = requireUser(caller, "workspace.invite_link");
      const { data: membership, error: membershipError } = await client.from("users").select("organization_id, primary_team_id").eq("id", user.userId).maybeSingle();
      if (membershipError) return refuse("lookup_failed", "Could not look up the current workspace.");
      if (!membership?.organization_id || !membership.primary_team_id) return refuse("no_team", "The signed-in person is not in a team yet.");
      const { data: existing, error } = await client.from("invites").select("token, expires_at")
        .eq("organization_id", membership.organization_id).eq("team_id", membership.primary_team_id)
        .eq("status", "active").gt("expires_at", new Date().toISOString()).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) return refuse("lookup_failed", "Could not look up an active workspace invite link.");
      if (existing) return { status: "ok", output: { url: `${loadConfig().appUrl}/invite/${existing.token}`, expiresAt: existing.expires_at } };
      const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
      const { data: created, error: insertError } = await client.from("invites").insert({ organization_id: membership.organization_id, team_id: membership.primary_team_id, token: generateInviteToken(), expires_at: expiresAt }).select("token").single();
      if (insertError || !created) return refuse("create_failed", "Could not create a workspace invite link.");
      return { status: "ok", output: { url: `${loadConfig().appUrl}/invite/${created.token}`, expiresAt } };
    },
  })];
}
