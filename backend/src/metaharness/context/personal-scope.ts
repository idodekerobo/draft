import type { SupabaseClient } from "@supabase/supabase-js";
import { requestingRunOf, type ToolCaller } from "draft-core/tools";
import { refuse, type ToolHandlerResult } from "../tools/tool-registry";
import type { PersonalOwner } from "./personal-memory-store";

/** Who `scope: "personal"` means for this call, or why the call may not use it. */
export async function personalScope(
  client: SupabaseClient,
  caller: ToolCaller,
): Promise<{ ok: true; owner: PersonalOwner } | { ok: false; refusal: ToolHandlerResult }> {
  const no = (why: string) => ({
    ok: false as const,
    refusal: refuse("scope_not_visible", `Personal memory is not available here: ${why}. Nothing was read or saved.`),
  });
  if (caller.origin.kind !== "person" || !caller.onBehalfOf) return no("this run does not act for one person in private");

  const run = requestingRunOf(caller);
  const sessionId = caller.sessionId ?? run?.sessionId ?? null;
  if (run && !sessionId) return no("this run has no private session");
  if (sessionId) {
    const { data } = await client.from("sessions").select("is_home, owner_user_id").eq("id", sessionId).maybeSingle();
    if (!data?.is_home || data.owner_user_id !== caller.onBehalfOf) return no("this session can be read by your team");
  }
  return { ok: true, owner: { workspaceId: caller.workspaceId, userId: caller.onBehalfOf } };
}

/** Deletes come from the person directly, never from an agent. */
export const canDeletePersonal = (caller: ToolCaller): boolean =>
  caller.origin.kind === "person" && !caller.origin.run && !requestingRunOf(caller) && caller.origin.via !== "mcp";
