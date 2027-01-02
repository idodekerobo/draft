import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ANY_RUN } from "draft-core/tools";
import type { WorkspaceEventType } from "../../../types/enums";
import { defineTool, refuse } from "../tool-registry";
import { callerWorkspaceId } from "./shared";

const EVENT_TYPES = [
  "source_items_added", "context_updated", "no_change", "needs_input", "input_resolved", "source_delayed", "context_restored", "manual_edit",
  "notification_done", "notification_not_mine", "notification_undone", "run_result", "notification_sent", "question_asked", "question_settled",
  "question_answered", "question_retracted", "routine_created", "routine_updated", "routine_deleted", "person_created", "person_approved", "person_rejected",
  "person_updated", "skill_added", "skill_updated", "skill_deleted", "connection_requested", "connection_channels_joined", "connection_channels_left",
  "connection_disconnected", "connection_message_posted", "file_created", "file_edited", "file_commented", "room_message_posted", "cloud_environment_changed",
] as const satisfies ReadonlyArray<WorkspaceEventType>;

export function createActivityTools(client: SupabaseClient) {
  const list = defineTool({
    name: "activity.list", mcp: true, allowedOrigins: ["person", ...ANY_RUN],
    input: z.object({ cursor: z.string().max(200).optional().describe("The nextCursor of the previous page, for older runs."), mine: z.boolean().optional().describe("True for only the runs and events made on the caller behalf."),
      since: z.string().datetime().optional().describe("An ISO time. Only runs and events from then on. Use it to see what changed since a run last looked."),
      expand: z.literal("steps").optional().describe("Pass steps to nest each run's steps (status, model, cost, documents changed) under it. Without it a run only has stepCount."),
      types: z.array(z.enum(EVENT_TYPES)).max(20).optional().describe("Event types to list, such as context_updated or run_result. Without it the events are notification history."),
    }),
    description: "What the workspace's agents have run, newest first, 50 at a time: routine runs, context updates, session summaries and interactive sessions, with status, timing and result. Pass nextCursor back as cursor for older runs. The first page also lists upcoming: one-time routines that have not run yet, soonest first, with who set each one (upcomingError true means that list failed to load). Pass expand: steps to nest each run's steps under it. For one routine's runs, use routines.runs. Each event names its actor: a person, an agent run, or the system. Question events carry `question`: its text, key, state, assigned person and answer as they are now. A response event also carries `message`: the answer or reason given at that moment. With types question_asked, the first page also has openQuestions: every open question, however old. A run sees private events only for the person it works for. File events (`file_created`, `file_edited`, `file_commented`) include `seeChange`: the exact call that shows what changed. Run it as given. Use `types` and `mine: true` to list only the changes you made.",
    handler: async ({ caller, input }) => {
      const workspaceId = callerWorkspaceId(caller);
      // A run reads as the person it works for, so the private-event rule holds for it too.
      const viewerId = caller.origin.kind === "person" ? caller.origin.userId : (caller.onBehalfOf ?? null);
      const { listActivity, parseCursor } = await import("../../../activity/service");
      const before = parseCursor(input.cursor);
      if (before === "invalid") return refuse("invalid_cursor", "That cursor isn't one this tool returned. Pass nextCursor from the previous page.");
      const page = await listActivity(client, workspaceId, before, viewerId, { mine: input.mine, since: input.since, types: input.types });
      if (input.expand !== "steps") return { status: "ok", output: page };
      const { getRunDetail } = await import("../../../activity/run-detail");
      const runs = await Promise.all(page.runs.map(async (run) => {
        if (run.stepCount === 0) return run;
        const detail = await getRunDetail(client, workspaceId, run.id, viewerId);
        return { ...run, steps: detail.ok ? detail.detail.steps : [] };
      }));
      return { status: "ok", output: { ...page, runs } };
    },
  });
  return [list];
}
