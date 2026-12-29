import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { dismissGetStarted, getNeedsYou } from "../../../notify/inbox/needs-you";
import { defineTool } from "../tool-registry";
import { requireUser } from "./shared";

/** The Home tools. They read and change one person's own Home, so only a signed-in person may call them. */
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

  return [needsYou, dismissChecklist];
}
