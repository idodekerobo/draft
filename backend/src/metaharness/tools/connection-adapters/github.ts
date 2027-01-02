import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../../../errors/record-error";
import { listWorkspaceGithubRepos } from "../definitions/github";
import type { ConnectionAdapter } from "./types";

export interface GithubDeps {
  listRepos?: (client: SupabaseClient, workspaceId: string) => Promise<string[]>;
}

/** GitHub has no verbs here: agents use git and gh in a cloud session. It only says which repositories are connected, when asked for by name. */
export function createGithubAdapter(client: SupabaseClient, deps: GithubDeps = {}): ConnectionAdapter {
  const listRepos = deps.listRepos ?? listWorkspaceGithubRepos;
  return {
    provider: "github",
    notConnectedMessage: "GitHub is not connected. A person can connect it with connections.connect.",
    actions: [],
    async describe({ caller, named }) {
      // The list can be long, so it is left out unless GitHub was asked for.
      if (!named) return {};
      try {
        return { repositories: await listRepos(client, caller.workspaceId) };
      } catch (error) {
        await recordError({ client, workspaceId: caller.workspaceId, operation: "execution", code: "github_repositories_failed", message: "Could not list the connected GitHub repositories", error });
        return { repositoriesError: "GitHub did not return the repository list. Try again in a minute." };
      }
    },
  };
}
