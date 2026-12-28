import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ACT_REFUSALS, actOnNotification, answerQuestion, listNotifications, type NotificationAction } from "../../../notify/inbox/notifications";
import { dismissGetStarted, getNeedsYou } from "../../../notify/inbox/needs-you";
import { defineTool, refuse } from "../tool-registry";
import { requireUser } from "./shared";

const notificationId = z.string().uuid().describe("The notification id, from notifications.list or home.needs_you.");

/** The Home tools. They read and change one person's own notifications, so only a signed-in person may call them. */
export function createHomeTools(client: SupabaseClient) {
  // TODO: let a run call these for its owner once routines can be private to that owner.
  const needsYou = defineTool({
    name: "home.needs_you",
    mcp: true,
    allowedOrigins: ["person"],
    description:
      "What needs the caller now, newest first: open approvals, questions an agent asked them, their open to-dos and other action notifications, " +
      "and failed sends from routines they own. Returns the total count and the rows. Reading changes nothing.",
    input: z.object({}),
    handler: async ({ caller }) => {
      const user = requireUser(caller, "home.needs_you");
      return { status: "ok", output: await getNeedsYou(client, user.workspaceId, user.userId), summary: "read what needs you" };
    },
  });

  const dismissChecklist = defineTool({
    name: "home.dismiss_get_started",
    allowedOrigins: ["person"],
    eventExempt: "it only hides the caller's own first-run checklist",
    description: "Hide the caller's Get started checklist on Home for good. Repeating it changes nothing.",
    input: z.object({}),
    handler: async ({ caller }) => {
      const user = requireUser(caller, "home.dismiss_get_started");
      await dismissGetStarted(client, user.userId);
      return { status: "ok", output: { dismissed: true }, summary: "dismissed the get started checklist" };
    },
  });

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

  const act = (name: "notifications.done" | "notifications.not_mine" | "notifications.undo", action: NotificationAction, description: string) =>
    defineTool({
      name,
      mcp: true,
      allowedOrigins: ["person"],
      eventExempt: "act_on_notification writes the event, with the person as actor",
      description,
      input: z.object({ notificationId }),
      auditArguments: (input) => ({ notificationId: input.notificationId }),
      handler: async ({ caller, input }) => {
        const user = requireUser(caller, name);
        const result = await actOnNotification(client, user.workspaceId, user.userId, input.notificationId, action);
        if (!result.ok) return refuse(result.code, ACT_REFUSALS[result.code]);
        return { status: "ok", output: { state: result.state, changed: result.changed, reassignNotificationId: result.reassignNotificationId }, summary: `${action}: ${result.state}` };
      },
    });

  const answer = defineTool({
    name: "notifications.answer",
    mcp: true,
    allowedOrigins: ["person"],
    eventExempt: "answer_question writes the event, with the person as actor",
    description: "Answer a question an agent asked the caller. The answer closes the card and a later context update applies it. A person's answer is final; it replaces an answer an agent settled from sources.",
    input: z.object({ notificationId, text: z.string().min(1).max(2000).describe("The answer, in plain words.") }),
    auditArguments: (input) => ({ notificationId: input.notificationId, answerBytes: Buffer.byteLength(input.text, "utf8") }),
    handler: async ({ caller, input }) => {
      const user = requireUser(caller, "notifications.answer");
      const result = await answerQuestion(client, user.workspaceId, user.userId, input.notificationId, input.text);
      if (!result.ok) return refuse(result.code, ACT_REFUSALS[result.code]);
      return { status: "ok", output: { state: result.state, changed: result.changed }, summary: "answered" };
    },
  });

  return [
    needsYou,
    dismissChecklist,
    list,
    act("notifications.done", "done", "Mark one of the caller's notifications done. Repeating it changes nothing."),
    act("notifications.not_mine", "not_mine", "Say a routed to-do or a question is not the caller's. It closes the card. A to-do goes back to the routine owner to reassign; a later context update can ask a question of someone else. Only to-dos and questions have this action."),
    answer,
    act("notifications.undo", "undo", "Take back done or not mine, which reopens the notification. It is refused once a later action was taken, such as the owner acting on the reassign card."),
  ];
}
