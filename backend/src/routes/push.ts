import { PUSH_CATEGORIES } from "draft-core/push";
import { z } from "zod";
import { withAuth } from "../auth/withAuth";
import { serviceClient } from "../db/client";
import { recordRouteError } from "../errors/route-error";
import { registerDevice, removeDevice } from "../notify/devices";
import { readPushSettings, updatePushSettings } from "../notify/push-settings";

/** These are per person, not per workspace, so a failure is recorded without one. */
function pushRoute<S extends z.ZodType>(code: string, schema: S | null, handler: (userId: string, input: z.output<S>) => Promise<object>) {
  return withAuth(async (req, caller) => {
    const parsed = schema?.safeParse(await req.json().catch(() => null));
    if (parsed && !parsed.success) return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
    try {
      return Response.json({ ok: true, ...(await handler(caller.userId, parsed?.data as z.output<S>)) });
    } catch (error) {
      recordRouteError({ workspaceId: null, allowUnattributed: true, operation: schema ? "commit" : "read", errorCode: code, error });
      return Response.json({ ok: false, error: code }, { status: 500 });
    }
  });
}

export const SETTINGS = pushRoute("push_settings_read_failed", null, async (userId) => ({ settings: await readPushSettings(serviceClient, userId) }));

const changes = z.strictObject(Object.fromEntries(PUSH_CATEGORIES.map((key) => [key, z.boolean().optional()])));
export const SETTINGS_UPDATE = pushRoute("push_settings_update_failed", changes, async (userId, input) => ({
  settings: await updatePushSettings(serviceClient, userId, input),
}));

// Apple's tokens are hex. The check also keeps them safe to put in a request path.
const token = z.string().regex(/^[0-9a-fA-F]{32,200}$/);
const device = z.object({ token, appId: z.enum(["us.draftai.draft", "us.draftai.draft.staging"]), environment: z.enum(["sandbox", "production"]) });
export const DEVICE_REGISTER = pushRoute("device_register_failed", device, async (userId, input) => {
  await registerDevice(serviceClient, userId, { token: input.token, app_id: input.appId, apns_environment: input.environment });
  return {};
});

// The token is in the body, not the path, so it stays out of request logs.
export const DEVICE_REMOVE = pushRoute("device_remove_failed", z.object({ token }), async (userId, input) => {
  await removeDevice(serviceClient, userId, input.token);
  return {};
});
