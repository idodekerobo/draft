import type { SupabaseClient } from "@supabase/supabase-js";
import { loadConfig } from "../config";
import { serviceClient } from "../db/client";
import { createOrganizationForUser } from "../organizations/service";
import { syncMembers } from "../people/sync-members";
import { createOnboardingService, type OnboardingDeps, type OnboardingSetup } from "./service";

type SetupRow = {
  id: string;
  user_id: string | null;
  capability_hash: string | null;
  capability_expires_at: string | null;
  team_intent: "create" | "join" | null;
  team_name: string | null;
  invite_token: string | null;
  workspace_id: string | null;
  pairing_attempt_id: string | null;
  pairing_expires_at: string | null;
  version: number;
  cancelled_at: string | null;
  finished_at: string | null;
  created_at: string;
};

function fromRow(row: SetupRow): OnboardingSetup {
  return {
    id: row.id,
    userId: row.user_id,
    capabilityHash: row.capability_hash,
    capabilityExpiresAt: row.capability_expires_at,
    teamIntent: row.team_intent,
    teamName: row.team_name,
    inviteToken: row.invite_token,
    workspaceId: row.workspace_id,
    pairingAttemptId: row.pairing_attempt_id,
    pairingExpiresAt: row.pairing_expires_at,
    version: row.version,
    cancelledAt: row.cancelled_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

function toRow(setup: OnboardingSetup): SetupRow {
  return {
    id: setup.id,
    user_id: setup.userId,
    capability_hash: setup.capabilityHash,
    capability_expires_at: setup.capabilityExpiresAt,
    team_intent: setup.teamIntent,
    team_name: setup.teamName,
    invite_token: setup.inviteToken,
    workspace_id: setup.workspaceId,
    pairing_attempt_id: setup.pairingAttemptId,
    pairing_expires_at: setup.pairingExpiresAt,
    version: setup.version,
    cancelled_at: setup.cancelledAt,
    finished_at: setup.finishedAt,
    created_at: setup.createdAt,
  };
}

function repo(client: SupabaseClient): OnboardingDeps["repo"] {
  return {
    async insert(row) {
      const { data, error } = await client.from("onboarding_setups").insert(toRow(row)).select("*").maybeSingle();
      if (error?.code === "23505") return "conflict";
      if (error || !data) throw error ?? new Error("insert_failed");
      return fromRow(data as SetupRow);
    },
    async update(id, version, patch) {
      const { data, error } = await client.from("onboarding_setups").update(toRow(patch as OnboardingSetup)).eq("id", id).eq("version", version).select("*").maybeSingle();
      if (error) throw error;
      return data ? fromRow(data as SetupRow) : "conflict";
    },
    async get(id) {
      const { data, error } = await client.from("onboarding_setups").select("*").eq("id", id).maybeSingle();
      if (error) throw error;
      return data ? fromRow(data as SetupRow) : null;
    },
    async findByCapabilityHash(hash) {
      const { data, error } = await client.from("onboarding_setups").select("*").eq("capability_hash", hash).is("cancelled_at", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      return data ? fromRow(data as SetupRow) : null;
    },
    async findActiveByUser(userId) {
      const { data, error } = await client.from("onboarding_setups").select("*").eq("user_id", userId).is("cancelled_at", null).is("finished_at", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      return data ? fromRow(data as SetupRow) : null;
    },
    async countRecentAnonymous(sinceIso) {
      const { count, error } = await client.from("onboarding_setups").select("id", { count: "exact", head: true }).is("user_id", null).gte("created_at", sinceIso);
      if (error) throw error;
      return count ?? 0;
    },
  };
}

async function membership(client: SupabaseClient, userId: string) {
  const { data: user, error } = await client.from("users").select("organization_id, primary_team_id, email").eq("id", userId).maybeSingle();
  if (error) throw error;
  if (!user?.organization_id || !user.primary_team_id) return { user, facts: { organizationId: user?.organization_id ?? null, teamId: user?.primary_team_id ?? null, workspaceId: null } };
  const { data: workspace, error: workspaceError } = await client.from("workspaces").select("id").eq("team_id", user.primary_team_id).order("created_at", { ascending: true }).limit(1).maybeSingle();
  if (workspaceError) throw workspaceError;
  return { user, facts: { organizationId: user.organization_id as string, teamId: user.primary_team_id as string, workspaceId: workspace?.id ?? null } };
}

async function identityOf(client: SupabaseClient, userId: string, workspaceId: string, email: string): Promise<"ok" | "conflict" | "missing"> {
  const { data: person, error } = await client.from("people").select("id").eq("workspace_id", workspaceId).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  const { data: identity, error: identityError } = await client.from("person_identities").select("person_id").eq("workspace_id", workspaceId).eq("provider", "email").eq("external_id", email.trim().toLowerCase()).eq("status", "confirmed").maybeSingle();
  if (identityError) throw identityError;
  if (!person || !identity) return "missing";
  return identity.person_id === person.id ? "ok" : "conflict";
}

export function productionOnboarding(client: SupabaseClient = serviceClient) {
  const deps: OnboardingDeps = {
    repo: repo(client),
    now: () => new Date(),
    appUrl: loadConfig().appUrl,
    async loadMembership(userId) {
      return (await membership(client, userId)).facts;
    },
    async createTeam(userId, name) {
      const created = await createOrganizationForUser(userId, name);
      if (!created.ok) return { error: created.error === "already_in_organization" ? "already_in_organization" : "create_failed" };
      return { workspaceId: created.organization.workspace_id };
    },
    async acceptInvite(userId, token) {
      const { data, error } = await client.rpc("accept_workspace_invite", { p_user_id: userId, p_token: token });
      if (error) {
        if (error.message.includes("membership_conflict")) return { error: "membership_conflict" };
        if (error.message.includes("invite_expired")) return { error: "invite_expired" };
        if (error.message.includes("invite_not_found")) return { error: "invite_not_found" };
        return { error: "join_failed" };
      }
      return { workspaceId: (data as { workspace_id: string | null }).workspace_id };
    },
    async readIdentity(userId, workspaceId) {
      const { user } = await membership(client, userId);
      if (!user?.email) return "missing";
      return identityOf(client, userId, workspaceId, user.email as string);
    },
    async syncIdentity(userId, workspaceId) {
      await syncMembers(client, workspaceId);
      return this.readIdentity(userId, workspaceId);
    },
    async markCompleted(userId, at) {
      await client.from("users").update({ onboarding_completed_at: at }).eq("id", userId).is("onboarding_completed_at", null);
    },
  };
  return createOnboardingService(deps);
}
