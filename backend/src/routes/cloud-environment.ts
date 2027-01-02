// The Settings page's view of the workspace's cloud environment. Every member may read and change it, and may reveal
// a secret's value. Agents use the cloud.* tools instead, which never return a value.
import { assertWorkspaceAccess } from "../auth/workspace-access";
import { withAuth } from "../auth/withAuth";
import { listCloudEnvironmentChanges, readCloudEnvironment, revealCloudSecret, setCloudSecrets, unsetCloudSecrets, updateCloudEnvironment, type CloudActor } from "../cloud-environments/store";
import { CloudEnvironmentError } from "../cloud-environments/validate";
import { serviceClient } from "../db/client";
import { recordError } from "../errors/record-error";
import { callSurface } from "../observability/is-agent-request";

type Request_ = Bun.BunRequest<"/workspaces/:id/cloud-environment">;
type SecretRequest = Bun.BunRequest<"/workspaces/:id/cloud-environment/secrets/:name">;

const refuse = (error: string, status: number, message?: string) => Response.json({ error, ...(message ? { message } : {}) }, { status });

async function answer(workspaceId: string, run: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await run());
  } catch (error) {
    if (error instanceof CloudEnvironmentError) return refuse(error.code, error.code === "not_found" ? 404 : 400, error.message);
    // A request body may hold secrets, so nothing of it goes into the error row.
    await recordError({ client: serviceClient, workspaceId, operation: "session", code: "cloud_environment_request_failed", message: "A cloud environment request failed", error });
    return refuse("cloud_environment_failed", 500);
  }
}

const view = async (workspaceId: string) => ({
  ...(await readCloudEnvironment(serviceClient, workspaceId)),
  changes: await listCloudEnvironmentChanges(serviceClient, workspaceId),
});

const actorOf = (req: Request, workspaceId: string, userId: string): CloudActor => ({ workspaceId, userId, byAgent: callSurface(req) === "cli" });

async function body(req: Request): Promise<Record<string, unknown> | null> {
  const parsed: unknown = await req.json().catch(() => null);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

export const GET = withAuth<Request_>(async (req, caller) => {
  const denied = await assertWorkspaceAccess(req.params.id, caller.userId);
  if (denied) return denied;
  return answer(req.params.id, () => view(req.params.id));
});

export const PATCH = withAuth<Request_>(async (req, caller) => {
  const workspaceId = req.params.id;
  const denied = await assertWorkspaceAccess(workspaceId, caller.userId);
  if (denied) return denied;
  const input = await body(req);
  if (!input || (input.setupScript !== undefined && typeof input.setupScript !== "string") || (input.allowedDestinations !== undefined && !strings(input.allowedDestinations)) || (input.systemPackages !== undefined && !strings(input.systemPackages))) return refuse("invalid_request", 400);
  return answer(workspaceId, async () => {
    await updateCloudEnvironment(serviceClient, actorOf(req, workspaceId, caller.userId), { setupScript: input.setupScript as string | undefined, destinations: input.allowedDestinations as string[] | undefined, packages: input.systemPackages as string[] | undefined });
    return view(workspaceId);
  });
});

export const secretPOST = withAuth<SecretRequest>(async (req, caller) => {
  const { id: workspaceId, name } = req.params;
  const denied = await assertWorkspaceAccess(workspaceId, caller.userId);
  if (denied) return denied;
  const input = await body(req);
  if (!input || typeof input.value !== "string") return refuse("invalid_request", 400);
  const value = input.value;
  return answer(workspaceId, async () => {
    await setCloudSecrets(serviceClient, actorOf(req, workspaceId, caller.userId), { [name]: value });
    return view(workspaceId);
  });
});

export const secretDELETE = withAuth<SecretRequest>(async (req, caller) => {
  const { id: workspaceId, name } = req.params;
  const denied = await assertWorkspaceAccess(workspaceId, caller.userId);
  if (denied) return denied;
  return answer(workspaceId, async () => {
    await unsetCloudSecrets(serviceClient, actorOf(req, workspaceId, caller.userId), [name]);
    return view(workspaceId);
  });
});

/** The value of one secret, for the app only. A CLI token is an agent's usual way in, so it is refused. */
export const secretGET = withAuth<SecretRequest>(async (req, caller) => {
  const { id: workspaceId, name } = req.params;
  const denied = await assertWorkspaceAccess(workspaceId, caller.userId);
  if (denied) return denied;
  if (callSurface(req) === "cli") return refuse("app_only", 403, "Secret values can be seen only in the Draft app.");
  return answer(workspaceId, async () => ({ value: await revealCloudSecret(serviceClient, workspaceId, name) }));
});
