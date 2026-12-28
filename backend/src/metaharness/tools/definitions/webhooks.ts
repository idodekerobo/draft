import type { SupabaseClient } from "@supabase/supabase-js";
import { MAX_ROOM_NAME_CHARS } from "draft-core/rooms";
import { z } from "zod";
import { createRoomWebhook, listRoomWebhooks, revokeRoomWebhook } from "../../../rooms/webhooks";
import { RoomError } from "../../../rooms/service";
import { defineTool, refuse, type ToolHandlerResult } from "../tool-registry";
import { callerWorkspaceId, requireUser } from "./shared";

const REFUSALS: Record<string, string> = {
  room_not_found: "Give the id of a channel from rooms.list. A webhook posts into a channel only.",
  room_archived: "That channel is archived.",
  webhook_not_found: "No live webhook has that id. Call webhooks.list for the ids.",
};

async function refusing(run: () => Promise<ToolHandlerResult>): Promise<ToolHandlerResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RoomError) return refuse(error.code, REFUSALS[error.code] ?? error.code);
    throw error;
  }
}

// A person only: a routine reads text from outside, which must not be able to open a way into the workspace.
export function createWebhookTools(client: SupabaseClient) {
  const list = defineTool({
    name: "webhooks.list", mcp: true, allowedOrigins: ["person"],
    description: "The webhooks that let an outside server post into a Draft channel: name, channel, URL, who made it and when it was last used. Secrets cannot be read again.",
    input: z.object({}),
    handler: async ({ caller }) => ({ status: "ok", output: { webhooks: await listRoomWebhooks(client, callerWorkspaceId(caller)) } }),
  });

  const create = defineTool({
    name: "webhooks.create", mcp: true, allowedOrigins: ["person"],
    eventExempt: "it changes no shared content, and the call audit records who made it",
    description: "Make a webhook so an outside server can post into one Draft channel. Returns its url and secret. The secret is shown only now: give it to the person or put it in their server's environment, and never post it in a room, a document or a commit. " +
      'The server posts with: POST <url>, header "Authorization: Bearer <secret>", JSON body {"text": "...", "id": "<uuid, optional, to retry safely>", "threadRootId": "<messageId of a top-level message, optional>"}. It returns {"ok": true, "messageId": "..."}.',
    input: z.object({
      roomId: z.string().uuid().describe("A channel id from rooms.list."),
      name: z.string().trim().min(1).max(MAX_ROOM_NAME_CHARS).describe("Shown as the author of its messages, such as the app's name."),
    }),
    handler: ({ caller, input }) => refusing(async () => {
      const user = requireUser(caller, "webhooks.create");
      const webhook = await createRoomWebhook(client, { workspaceId: callerWorkspaceId(caller), roomId: input.roomId, name: input.name, createdByUserId: user.userId });
      return { status: "ok", output: webhook, summary: `Made a webhook for #${webhook.channel}` };
    }),
  });

  const revoke = defineTool({
    name: "webhooks.revoke", mcp: true, allowedOrigins: ["person"], destructive: true,
    eventExempt: "it changes no shared content, and the call audit records who revoked it",
    description: "Turn off a webhook for good. Its server can no longer post. Messages it already posted stay. To replace a secret, make a new webhook, update the server, then revoke the old one.",
    input: z.object({ webhookId: z.string().uuid().describe("An id from webhooks.list.") }),
    handler: ({ caller, input }) => refusing(async () => {
      await revokeRoomWebhook(client, input.webhookId, callerWorkspaceId(caller));
      return { status: "ok", output: { revoked: true }, summary: "Revoked a webhook" };
    }),
  });

  return [list, create, revoke];
}
