import type { SupabaseClient } from "@supabase/supabase-js";
import { recordError } from "../errors/record-error";
import { defaultChannels } from "../notify/outbound/delivery/send";
import { deliverNotification } from "../notify/outbound/delivery/deliver";
import { isFailure, resolvePerson } from "../notify/outbound/delivery/resolve-person";

/**
 * Tells the team that an unattended agent (a cloud session or a routine) changed the cloud environment. Its edit runs
 * in every teammate's sandbox, and nobody watched it being made. A failed notice never fails the change.
 */
export async function noticeAgentChange(client: SupabaseClient, input: { workspaceId: string; userId: string; runId: string; changed: string }): Promise<void> {
  try {
    const { data, error } = await client.from("people").select("id").eq("workspace_id", input.workspaceId).eq("status", "active").not("user_id", "is", null);
    if (error) throw error;
    const channels = defaultChannels(client);
    for (const { id } of (data ?? []) as Array<{ id: string }>) {
      const person = await resolvePerson(client, input.workspaceId, id);
      if (isFailure(person)) continue;
      await deliverNotification(client, channels, person, {
        subject: "Cloud environment changed by an agent",
        text: `An agent changed the ${input.changed} of your workspace's cloud environment. It applies to every teammate's cloud sessions. Check it in Settings.`,
        idempotencyKey: `cloud-environment:${input.runId}:${Math.floor(Date.now() / 600_000)}`,
        attribution: "Draft",
        origin: { senderUserId: input.userId, agentRunId: input.runId, scheduledTaskId: null },
      });
    }
  } catch (error) {
    await recordError({ client, workspaceId: input.workspaceId, operation: "delivery", code: "cloud_environment_notice_failed", message: "Telling the team about an agent's cloud environment change failed", error });
  }
}
