import type { CreatedRoomWebhook, RoomWebhookSummary } from "draft-core/rooms";
import type { RoomsRequest } from "../rooms/client";

export interface WebhooksOverview {
  webhooks: RoomWebhookSummary[];
  channels: Array<{ id: string; name: string }>;
}

export interface WebhooksApi {
  load(): Promise<WebhooksOverview>;
  create(input: { roomId: string; name: string }): Promise<CreatedRoomWebhook>;
  revoke(webhookId: string): Promise<void>;
}

/** Webhooks live under the workspace's rooms, so each app's Rooms request reaches them. */
export function createWebhooksApi(request: RoomsRequest): WebhooksApi {
  return {
    load: () => request<WebhooksOverview>("GET", "/webhooks"),
    create: async (input) => (await request<{ webhook: CreatedRoomWebhook }>("POST", "/webhooks", input)).webhook,
    revoke: async (webhookId) => { await request("POST", `/webhooks/${webhookId}/revoke`, {}); },
  };
}
