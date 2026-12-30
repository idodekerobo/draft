import { withAuth } from "../auth/withAuth";
import { assertWorkspaceAccess } from "../auth/workspace-access";
import { meetingsArePublic, setMeetingsPublic } from "../connections/meeting-visibility";
import { serviceClient } from "../db/client";
import { recordRouteError } from "../errors/route-error";
import { isAdmin } from "../people/decide";

type Request = Bun.BunRequest<"/workspaces/:id/meetings-visibility">;

function failure(error: string, status: number, detail?: unknown, workspaceId?: string): Response {
  if (status >= 500) recordRouteError({ workspaceId: workspaceId ?? null, operation: "auth", errorCode: error, error: detail });
  return Response.json({ ok: false, error }, { status });
}

export const GET = withAuth<Request>(async (req, caller) => {
  const denied = await assertWorkspaceAccess(req.params.id, caller.userId);
  if (denied) return denied;
  try {
    const [isPublic, canEdit] = await Promise.all([meetingsArePublic(serviceClient, req.params.id), isAdmin(serviceClient, caller.userId)]);
    return Response.json({ ok: true, public: isPublic, can_edit: canEdit });
  } catch (error) {
    return failure("meetings_visibility_lookup_failed", 500, error, req.params.id);
  }
});

/** Only an organization owner or admin may change it, because it decides who reads teammates' meetings. */
export const PUT = withAuth<Request>(async (req, caller) => {
  const denied = await assertWorkspaceAccess(req.params.id, caller.userId);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return failure("invalid_json", 400);
  }
  const { public: isPublic, includePast = false } = (body ?? {}) as { public?: unknown; includePast?: unknown };
  if (typeof isPublic !== "boolean" || typeof includePast !== "boolean") return failure("invalid_input", 400);

  try {
    if (!(await isAdmin(serviceClient, caller.userId))) return failure("not_admin", 403);
    await setMeetingsPublic(serviceClient, req.params.id, { public: isPublic, includePast });
    return Response.json({ ok: true, public: isPublic });
  } catch (error) {
    return failure("meetings_visibility_save_failed", 500, error, req.params.id);
  }
});
