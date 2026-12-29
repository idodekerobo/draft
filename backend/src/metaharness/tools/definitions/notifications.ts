import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ANY_RUN } from "draft-core/tools";
import type { NotifyChannelId, NotifyResult } from "draft-core/notify";
import { resendSettings } from "../../../config";
import type { ResendDeps } from "../../../notify/outbound/channels/email/resend";
import { defaultChannels } from "../../../notify/outbound/delivery/send";
import type { NotifyChannel } from "../../../notify/outbound/delivery/types";
import { listNotifications } from "../../../notify/inbox/notifications";
import { respondSchema, respondToNotification } from "../../../notify/inbox/respond";
import type { MessageResult } from "../../../notify/senders/agent/result";
import { agentMessageSchema, sendAgentMessage } from "../../../notify/senders/agent/send";
import { agentNotificationStatus } from "../../../notify/senders/agent/status";
import { defineTool, refuse, type ToolHandlerResult } from "../tool-registry";
import { requireUser } from "./shared";

/** Everything a notification can do: send one, respond to one, list your own and check delivery. */
export function createNotificationTools(
  client: SupabaseClient,
  deps: { channels?: Record<NotifyChannelId, NotifyChannel>; statusApiKey?: () => string | undefined; resend?: ResendDeps } = {},
) {
  const channels = deps.channels ?? defaultChannels(client);
  const statusApiKey = deps.statusApiKey ?? (() => resendSettings().statusApiKey);

  const send = defineTool({
    name: "notifications.send",
    mcp: true,
    description:
      "Send a message to one teammate, by their id from people.find. Only active teammates can be messaged, and only on channels where Draft can reach them. " +
      "When a relevant conversation is available, read recent messages with connections.read and do not repeat a message already sent. " +
      "A line saying which Draft agent or person sent it ends the message; you cannot change that line. Write only the body. Message only the people your instructions name. " +
      "Channels: slack (a direct message) and email (to the teammate's verified address; you never supply an address). Omit channels to use the person's own. " +
      "Write `text`, or `html` for a richer email, or both. If you send only `html`, Draft makes the plain text from it. Slack uses the text and ignores `subject` and `html`. " +
      "For email, `subject` is a short, factual topic such as 'Your meeting follow-ups', 'Review needed for the launch plan' or 'Weekly research update'. Draft adds the 'Draft: ' prefix once, so do not write it. " +
      "Without a subject, a text-only email is titled 'Draft: New message'. Recurring routines should reuse the same subject pattern each run. " +
      "type 'question' puts a card with an answer box on the person's Home, for something only they can decide: first do all you can yourself (read the sources and transcripts, check the code), then ask one short question and say what you checked. A question needs key, a stable key such as customer.big.pilot_status. Before you ask, read openQuestions with activity.list and types [question_asked]: never ask an open question again under a new key. The question and its answer are visible to the workspace. A person can have at most 3 open questions. Asking again with the same key while the card is open adds no second card and returns alreadyOpen with openSince. To settle or retract an open question, use notifications.respond. " +
      "Pass `idempotencyKey` (for example 'meeting-123-followups') for retries: the same key and content returns the same notification with saved channel results, and sends only channels without a delivery record. Recorded failures are not retried by repeating the call. The same key with different content or recipients is refused. " +
      "The result has a notificationId and one entry per channel: queued, sent, delayed, delivered, bounced, complained, or failed with not_reachable, provider_error, or recording_error. Queued means acceptance is pending or uncertain; do not switch keys to force a resend. For email, sent means the provider accepted it, not that it arrived: call notifications.status with the notificationId to check. A failure on one channel does not stop the others.",
    input: agentMessageSchema,
    // No message text: the event is private to the recipient and says only that a message went out.
    event: (input, output) => {
      const result = output as NotifyResult & { alreadyOpen?: boolean };
      // An already open question changed nothing.
      if (result.alreadyOpen) return null;
      return {
        type: input.type === "question" ? "question_asked" : "notification_sent",
        summary: input.type === "question" ? "Question asked" : "Message sent",
        payload: { notificationId: result.notificationId, ...(input.key ? { key: input.key } : {}) },
        // The workspace reads questions, so nobody asks one twice. Only the assigned person gets the card.
        visibility: input.type === "question" ? "shared" : "private",
        audiencePersonId: input.personId,
      };
    },
    auditArguments: (input) => ({
      personId: input.personId,
      textBytes: input.text ? Buffer.byteLength(input.text, "utf8") : 0,
      htmlBytes: input.html ? Buffer.byteLength(input.html, "utf8") : 0,
      subjectChars: input.subject?.length ?? 0,
      type: input.type,
      key: input.key,
      link: input.link,
      channels: input.channels,
    }),
    handler: async ({ input, caller }) => messageToolResult(await sendAgentMessage(client, channels, caller, input)),
  });

  const status = defineTool({
    name: "notifications.status",
    mcp: true,
    description:
      "Check what happened to a message sent with notifications.send, by its notificationId. Returns one entry per channel with its status: " +
      "queued, sent (the provider accepted it), delivered (the recipient's mail server accepted it), delayed, bounced, complained or failed. " +
      "Delivered does not mean the message was read or reached the inbox. Reading status never sends anything. " +
      "You can check messages you sent or received, messages sent by this run or sent or received by the person it works for, and messages shared with the team. " +
      "If refreshed is false, the latest status could not be fetched and the saved one is shown.",
    input: z.object({ notificationId: z.string().uuid().describe("The Draft notificationId returned by notifications.send, not the provider's email id.") }),
    auditArguments: (input) => ({ notificationId: input.notificationId }),
    handler: async ({ input, caller }) => messageToolResult(await agentNotificationStatus(client, caller, input, { statusApiKey, resend: deps.resend })),
  });

  const respond = defineTool({
    name: "notifications.respond",
    mcp: true,
    allowedOrigins: ["person", ...ANY_RUN],
    eventExempt: "apply_notification_change writes the event in the same transaction as the change",
    description:
      "Respond to a notification. The person it was sent to uses: answer (a question; message is the answer), done (a to-do or other card, never a question), " +
      "not_mine (a to-do or question that is not theirs; a to-do goes back to the routine owner to reassign) or undo (takes back done or not_mine, unless a later action was taken). " +
      "A person's answer is final against agents; they can answer again to correct it, and the latest answer wins. Answer only with what the person told you. " +
      "An agent run uses, on an open question only: settle (message is the answer the sources show; cite them in evidence) or retract (message says why the question no longer matters). " +
      "Everything about a question, including the message, is visible to the workspace.",
    input: respondSchema,
    auditArguments: (input) => ({ notificationId: input.notificationId, action: input.action, messageBytes: input.message ? Buffer.byteLength(input.message, "utf8") : 0, evidenceCount: input.evidence?.length ?? 0 }),
    handler: async ({ input, caller }) => {
      const result = await respondToNotification(client, caller, input);
      if (!result.ok) return refuse(result.code, result.message);
      const { ok: _ok, ...output } = result;
      return { status: "ok", output, summary: `${input.action}: ${result.state}` };
    },
  });

  // TODO: let a run list these for its owner once routines can be private to that owner.
  const list = defineTool({
    name: "notifications.list",
    mcp: true,
    allowedOrigins: ["person"],
    description: "The caller's own notifications, newest first, up to 100. Filter to those that need action, or by state (open, done, not_mine, retracted).",
    input: z.object({
      needsAction: z.boolean().optional().describe("True for only the notifications that need the caller to act."),
      state: z.enum(["open", "done", "not_mine", "retracted"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    handler: async ({ caller, input }) => {
      const user = requireUser(caller, "notifications.list");
      return { status: "ok", output: { notifications: await listNotifications(client, user.workspaceId, user.userId, input) } };
    },
  });

  return [send, respond, list, status];
}

function messageToolResult<T>(result: MessageResult<T>): ToolHandlerResult {
  return result.ok ? { status: "ok", output: result.output, summary: result.summary } : refuse(result.code, result.message);
}
