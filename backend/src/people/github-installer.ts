import type { SupabaseClient } from "@supabase/supabase-js";
import { addIdentity } from "./match";
import { syncMembers } from "./sync-members";

/**
 * Records the GitHub login of the person who installed the app on their personal account.
 * The login is the external id because pull requests and commits name the author that way,
 * and a search for that person matches the external id.
 */
export async function recordGithubInstaller(
  client: SupabaseClient,
  input: { workspaceId: string; userId: string; login: string; connectionId: string },
): Promise<void> {
  const login = input.login.trim();
  if (!login) return;

  await syncMembers(client, input.workspaceId);
  const { data, error } = await client
    .from("people")
    .select("id")
    .eq("workspace_id", input.workspaceId)
    .eq("user_id", input.userId)
    .maybeSingle();
  if (error) throw error;
  if (!data?.id) return;

  await addIdentity(client, input.workspaceId, data.id as string, {
    provider: "github",
    externalId: login,
    handle: login,
    status: "confirmed",
    connectionId: input.connectionId,
  });
}
