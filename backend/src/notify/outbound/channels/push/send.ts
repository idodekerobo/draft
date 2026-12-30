import type { SupabaseClient } from "@supabase/supabase-js";
import { PUSH_EVENT, type Push } from "draft-core/push";
import { userTopic } from "draft-core/rooms";
import { recordError } from "../../../../errors/record-error";
import { removeDevice, userDevices } from "../../../devices";
import { apnsConfig, apnsPayload, sendApns } from "./apns";

/** Delivers one push to a person: a live event for open desktop apps, and Apple's service for their phones. */
export async function sendPush(client: SupabaseClient, input: { workspaceId: string; userId: string; push: Push; badge: () => Promise<number> }): Promise<void> {
  const { workspaceId, userId, push } = input;
  const signal = await client.rpc("broadcast_signal", { p_topic: userTopic(userId), p_event: PUSH_EVENT, p_payload: push });
  if (signal.error) throw signal.error;

  const config = apnsConfig();
  if (!config) return;
  const devices = await userDevices(client, userId);
  if (!devices.length) return;
  const payload = apnsPayload(push, await input.badge());
  await Promise.all(devices.map(async (device) => {
    const result = await sendApns(config, device, payload);
    if (result.status === "gone") await removeDevice(client, userId, device.token);
    // Never the token or the message text.
    if (result.status === "failed") await recordError({ client, workspaceId, operation: "delivery", code: "apns_send_failed", message: "Apple did not accept a push", detail: { recipientUserId: userId, reason: result.reason } });
  }));
}
