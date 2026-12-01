import type { SupabaseClient } from "@supabase/supabase-js";
import { loadConfig } from "../config";
import { decryptCredentialPayload } from "../credentials/crypto";
import { serviceClient } from "../db/client";
import { recordError } from "../errors/record-error";
import { listRecentFirefliesTranscriptIds } from "../ingestion/fireflies/fetch-meeting";
import { ingestFirefliesMeeting } from "../ingestion/fireflies/normalize";
import { listGranolaNotes } from "../ingestion/granola/fetch-note";
import { ingestGranolaNote } from "../ingestion/granola/normalize";
import { createOrganizationForUser } from "../organizations/service";
import { syncMembers } from "../people/sync-members";
import { MEETING_IMPORT_LIMIT, planMeetingImport, readMeetingImport, type MeetingImportRecord } from "./meeting-import";
import { createOnboardingService, type OnboardingDeps, type OnboardingSetup } from "./service";

const LEASE_MS = 10 * 60 * 1000;

type SetupRow = {
  id: string;
  user_id: string | null;
  capability_hash: string | null;
  capability_expires_at: string | null;
  outcomes: string[] | null;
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
    outcomes: row.outcomes as OnboardingSetup["outcomes"],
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
    outcomes: setup.outcomes,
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

function importFacts(record: MeetingImportRecord) {
  return { status: record.status, imported: record.sourceIds.length, errors: record.errors };
}

async function meetingConnection(client: SupabaseClient, workspaceId: string, userId: string): Promise<{ provider: "fireflies" | "granola"; status: "connected" | "pending" } | null> {
  const { data, error } = await client.from("connections").select("provider, status, connected_by_user_id").eq("workspace_id", workspaceId).in("provider", ["fireflies", "granola"]).neq("status", "revoked");
  if (error) throw error;
  const rows = (data ?? []) as Array<{ provider: string; status: string; connected_by_user_id: string | null }>;
  const mine = rows.filter((row) => row.connected_by_user_id === userId || row.connected_by_user_id === null);
  const live = mine.find((row) => row.status === "active" || row.status === "degraded");
  const pending = mine.find((row) => row.status === "pending");
  const chosen = live ?? pending;
  if (!chosen || (chosen.provider !== "fireflies" && chosen.provider !== "granola")) return null;
  return { provider: chosen.provider, status: live ? "connected" as const : "pending" as const };
}

async function runImport(client: SupabaseClient, workspaceId: string, userId: string) {
  const { data, error } = await client.from("connections").select("id, provider, status, credential_id, connected_by_user_id, cursor_json").eq("workspace_id", workspaceId).in("provider", ["fireflies", "granola"]).in("status", ["active", "degraded"]).order("created_at", { ascending: true });
  if (error) throw error;
  const rows = (data ?? []) as Array<{ id: string; provider: string; credential_id: string; connected_by_user_id: string | null; cursor_json: Record<string, unknown> | null }>;
  const connection = rows.find((row) => row.connected_by_user_id === userId || row.connected_by_user_id === null);
  if (!connection) return { status: "not_started" as const, imported: 0, errors: [] };
  const current = readMeetingImport(connection.cursor_json);
  if (current.sourceIds.length >= MEETING_IMPORT_LIMIT || current.status === "empty" || current.status === "ready") return importFacts(current);

  const operationId = current.operationId || crypto.randomUUID();
  const { data: claim, error: claimError } = await client.rpc("claim_connection_meeting_import", {
    p_connection_id: connection.id,
    p_operation_id: operationId,
    p_lease_until: new Date(Date.now() + LEASE_MS).toISOString(),
  });
  if (claimError) throw claimError;
  if (!(claim as { claimed?: boolean })?.claimed) return { status: "running" as const, imported: current.sourceIds.length, errors: current.errors };

  const { data: credential, error: credentialError } = await client.from("credentials").select("encrypted_payload, encryption_key_version").eq("id", connection.credential_id).single();
  if (credentialError || !credential) throw credentialError ?? new Error("credential_missing");
  const plaintext = decryptCredentialPayload(credential.encrypted_payload, credential.encryption_key_version as string);
  const parsed = JSON.parse(plaintext) as { api_token?: string };
  if (!parsed.api_token) throw new Error("credential_missing_token");

  let candidates: string[] = [];
  try {
    if (connection.provider === "granola") {
      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const page = await listGranolaNotes(parsed.api_token, { createdAfter: since });
      candidates = page.notes.map((note) => note.id);
    } else {
      candidates = await listRecentFirefliesTranscriptIds(parsed.api_token, MEETING_IMPORT_LIMIT);
    }
  } catch (listError) {
    await recordError({ workspaceId, connectionId: connection.id, operation: "ingestion", code: "meeting_import_list_failed", message: "Could not list recent meetings", error: listError });
    const failed = { ...current, operationId, status: "failed" as const, errors: [...current.errors, "list_failed"] };
    await client.from("connections").update({ cursor_json: { ...(connection.cursor_json ?? {}), recent_meetings: failed } }).eq("id", connection.id);
    return importFacts(failed);
  }

  const planned = planMeetingImport({ ...current, operationId }, candidates);
  const ingested: string[] = [];
  const errors = [...current.errors];
  for (const id of planned.ingest) {
    try {
      if (connection.provider === "granola") {
        await ingestGranolaNote({ id: connection.id, workspace_id: workspaceId, connected_by_user_id: connection.connected_by_user_id }, connection.credential_id, id, client);
      } else {
        await ingestFirefliesMeeting({ id: connection.id, workspace_id: workspaceId, connected_by_user_id: connection.connected_by_user_id }, connection.credential_id, id, client);
      }
      ingested.push(id);
    } catch (ingestError) {
      errors.push(id);
      await recordError({ workspaceId, connectionId: connection.id, operation: "ingestion", code: "meeting_import_item_failed", message: "Could not import a meeting", error: ingestError, detail: { sourceId: id } });
    }
  }
  const status = ingested.length + current.sourceIds.length > 0 ? "ready" : errors.length ? "failed" : "empty";
  const next: MeetingImportRecord = { operationId, status, sourceIds: [...current.sourceIds, ...ingested], errors };
  await client.from("connections").update({ cursor_json: { ...(connection.cursor_json ?? {}), recent_meetings: next } }).eq("id", connection.id);
  return importFacts(next);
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
    meetingConnection: (workspaceId, userId) => meetingConnection(client, workspaceId, userId),
    async meetingImport(workspaceId, userId) {
      const { data, error } = await client.from("connections").select("cursor_json, connected_by_user_id").eq("workspace_id", workspaceId).in("provider", ["fireflies", "granola"]).neq("status", "revoked");
      if (error) throw error;
      const row = ((data ?? []) as Array<{ cursor_json: Record<string, unknown> | null; connected_by_user_id: string | null }>).find((item) => item.connected_by_user_id === userId || item.connected_by_user_id === null);
      return row ? importFacts(readMeetingImport(row.cursor_json)) : null;
    },
    runMeetingImport: (workspaceId, userId) => runImport(client, workspaceId, userId),
    async markCompleted(userId, at) {
      await client.from("users").update({ onboarding_completed_at: at }).eq("id", userId).is("onboarding_completed_at", null);
    },
  };
  return createOnboardingService(deps);
}
