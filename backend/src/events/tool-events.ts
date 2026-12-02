import type { SupabaseClient } from "@supabase/supabase-js";
import { callerRun, type ToolCaller } from "draft-core/tools";
import type { ToolEvent } from "../metaharness/tools/tool-registry";
import type { WorkspaceEventActorKind } from "../types/enums";
import { insertEvent } from "./insert-event";

export interface EventActor {
  actor_kind: WorkspaceEventActorKind;
  actor_person_id: string | null;
  agent_run_id: string | null;
}

/** The person row of a user in a workspace, or null when they have none. */
export async function personIdOfUser(client: SupabaseClient, workspaceId: string, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const { data, error } = await client.from("people").select("id").eq("workspace_id", workspaceId).eq("user_id", userId).maybeSingle();
  if (error) throw error;
  return (data as { id: string } | null)?.id ?? null;
}

/**
 * Who a tool call's event is attributed to. A call made through a run is the agent's, and the person is who the run
 * acts for. A call a person makes themselves is theirs. The person is null when nobody has a person row.
 */
export async function actorOfCaller(client: SupabaseClient, caller: ToolCaller): Promise<EventActor> {
  const run = callerRun(caller);
  const userId = run ? run.onBehalfOf : caller.origin.kind === "person" ? caller.origin.userId : null;
  const personId = await personIdOfUser(client, caller.workspaceId, userId);
  return { actor_kind: run ? "agent" : "person", actor_person_id: personId, agent_run_id: run?.id ?? null };
}

/** Appends the event a successful tool call declared. The server writes it, never the model. */
export async function appendToolEvent(client: SupabaseClient, caller: ToolCaller, event: ToolEvent): Promise<void> {
  const actor = await actorOfCaller(client, caller);
  await insertEvent(client, caller.workspaceId, {
    event_type: event.type,
    summary: event.summary,
    payload_json: event.payload ?? {},
    context_version_id: event.contextVersionId ?? null,
    visibility: event.visibility ?? "shared",
    audience_person_id: event.audiencePersonId ?? null,
    ...actor,
  });
}
