import { serviceClient } from "../db/client";
import { slugify, withRandomSuffix } from "./slug";
import { createInitialWorkspaceSynthesis } from "../routines/built-in/synthesis/register-workspace-synthesis";

const MAX_SLUG_ATTEMPTS = 4;
const UNIQUE_VIOLATION = "23505";

export interface CreatedOrganization {
  organization_id: string;
  team_id: string;
  workspace_id: string;
}

/** Creates the caller's team, or reports that they already belong to one. */
export async function createOrganizationForUser(userId: string, name: string): Promise<
  | { ok: true; organization: CreatedOrganization }
  | { ok: false; error: "already_in_organization" | "user_not_found" | "slug_unavailable" | "create_failed" }
> {
  const baseSlug = slugify(name);
  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt++) {
    const { data, error } = await serviceClient.rpc("create_organization_for_user", {
      p_user_id: userId,
      p_org_name: name,
      p_org_slug: attempt === 0 ? baseSlug : withRandomSuffix(baseSlug),
      p_workspace_slug: baseSlug,
    });
    if (!error) {
      try {
        await createInitialWorkspaceSynthesis({ id: (data as CreatedOrganization).workspace_id });
      } catch (synthesisError) {
        console.error("initial workspace synthesis registration failed", { workspaceId: (data as CreatedOrganization).workspace_id, error: synthesisError });
      }
      return { ok: true, organization: data as CreatedOrganization };
    }
    if (error.message === "already_in_organization") return { ok: false, error: "already_in_organization" };
    if (error.message === "user_not_found") return { ok: false, error: "user_not_found" };
    if (error.code !== UNIQUE_VIOLATION) {
      console.error("create organization failed", { userId, error: error.message });
      return { ok: false, error: "create_failed" };
    }
  }
  return { ok: false, error: "slug_unavailable" };
}
