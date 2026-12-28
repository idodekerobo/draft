import { MAX_ROOM_MESSAGE_CHARS, ROOM_ERRORS } from "draft-core/rooms";
import { z } from "zod";
import { serviceClient } from "../../db/client";
import { recordRouteError } from "../../errors/route-error";
import { RoomError, postMessage } from "../../rooms/service";
import { markRoomWebhookUsed, roomWebhookIsRateLimited, verifyRoomWebhook, type VerifiedRoomWebhook } from "../../rooms/webhooks";

const bodySchema = z.object({
  text: z.string().max(MAX_ROOM_MESSAGE_CHARS).refine((text) => text.trim() !== ""),
  id: z.string().uuid().optional(),
  threadRootId: z.string().uuid().optional(),
});

const refuse = (status: number, error: string, headers?: Record<string, string>) => Response.json({ error }, { status, headers });

// Database errors can quote the row in `details`, which holds the message text, so only these two fields are kept.
const safeError = (error: unknown) => {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return { code, message };
};

export async function POST(request: Bun.BunRequest<"/webhooks/rooms/:webhookId">): Promise<Response> {
  let webhook: VerifiedRoomWebhook | null = null;
  const record = (errorCode: string, error: unknown) =>
    recordRouteError({ workspaceId: webhook?.workspaceId ?? null, allowUnattributed: true, operation: "ingestion", errorCode, error: safeError(error), detail: { webhookId: webhook?.id } });
  try {
    const secret = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    webhook = await verifyRoomWebhook(serviceClient, request.params.webhookId, secret);
    if (!webhook) return refuse(401, "unauthorized");

    const body = bodySchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return refuse(400, "invalid_request");
    if (await roomWebhookIsRateLimited(serviceClient, webhook)) return refuse(429, "rate_limited", { "Retry-After": "60" });

    const message = await postMessage(serviceClient, {
      id: body.data.id ?? crypto.randomUUID(), workspaceId: webhook.workspaceId, roomId: webhook.roomId,
      authorKind: "agent", authorUserId: null, threadRootId: body.data.threadRootId, body: body.data.text,
      metadata: { appName: webhook.name, webhookId: webhook.id },
    });
    // The message is saved, so a failure here must not make the caller send it again.
    await markRoomWebhookUsed(serviceClient, webhook.id).catch((error) => record("room_webhook_touch_failed", error));
    return Response.json({ ok: true, messageId: message.id }, { status: 201 });
  } catch (error) {
    if (error instanceof RoomError) return refuse(ROOM_ERRORS[error.code], error.code);
    record("room_webhook_post_failed", error);
    return refuse(500, "internal_error");
  }
}
