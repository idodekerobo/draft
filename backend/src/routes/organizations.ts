import { z } from "zod";
import { withAuth } from "../auth/withAuth";
import { createOrganizationForUser } from "../organizations/service";

const BodySchema = z.object({ name: z.string().trim().min(1).max(80) });

export const POST = withAuth(async (req, caller) => {
  const body = BodySchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return Response.json({ error: "invalid_name" }, { status: 400 });
  const created = await createOrganizationForUser(caller.userId, body.data.name);
  if (!created.ok) {
    const status = created.error === "already_in_organization" ? 409 : created.error === "user_not_found" ? 404 : 500;
    return Response.json({ error: created.error === "user_not_found" ? "not_found" : created.error }, { status });
  }
  return Response.json({ ...created.organization, organization_name: body.data.name }, { status: 201 });
});
