import { STEP_FILE_PREFIX } from "../../metaharness/context/context-version-files";
import type { AnyDraftToolPermission } from "draft-core/tools";

export interface EnvironmentContext {
  /** A date, YYYY-MM-DD. */
  today: string;
  /** Where the window of new material starts: an ISO time, or null when there was no earlier run. */
  since: string | null;
  /** Keys of the earlier steps whose answers this step reads. */
  inputsFrom?: ReadonlyArray<string>;
}

const has = (permissions: ReadonlyArray<AnyDraftToolPermission>, tool: string, provider?: string): boolean =>
  permissions.some((permission) => permission.tool === tool && (provider === undefined || permission.provider === provider));

const asksQuestions = (permissions: ReadonlyArray<AnyDraftToolPermission>): boolean =>
  permissions.some((permission) => permission.tool === "notifications.send" && (permission.limits as { types?: string[] } | undefined)?.types?.includes("question"));

/**
 * What a step's agent can reach, said in plain words and built from the step's own permissions, so the prompt never
 * promises a tool the step does not have.
 */
export function environmentBlock(permissions: ReadonlyArray<AnyDraftToolPermission>, context: EnvironmentContext): string {
  const lines = [
    "# Your environment",
    "",
    `Today is ${context.today}. You work on Draft's company context: Markdown documents that teammates and agents read to learn the current state of the company.`,
    "",
    "What you can use, and how:",
  ];
  if (has(permissions, "context.read") || has(permissions, "context.list")) {
    lines.push("- **Context documents:** `input/context/` is a read-only copy of the documents as they are now. `context.read` gives the latest text. `context.list` lists the dimensions. `input/context/memory/` holds the day, week and month log.");
  }
  if (has(permissions, "context.edit") || has(permissions, "context.write")) {
    lines.push(
      "- **Changing documents:** `context.edit` replaces exact old text with new text, or deletes it, in one document. Each edit needs old_text that occurs exactly once. It needs no sha, and a call is saved when all its edits apply. Use `context.write` to create a document or replace one whole: send its complete content, with the document's sha as `baseSha` (`null` for a new one). If a write returns a conflict, merge into `currentContent` and write again. Never modify the files under `input/`.",
    );
  }
  if (has(permissions, "sources.list")) {
    const since = context.since ? `since ${context.since}` : "from the earliest on record";
    lines.push(
      `- **Sources** (meetings, Slack, email, GitHub commits and pull requests, summaries of coding sessions), ${since}: \`sources.list\` (newest first, with each source_item_id), \`sources.search\` (finds sources that mention words) and \`sources.read\` (the full item). A coding session's default is a summary; its \`transcript\` representation shows what was really done.`,
    );
  }
  if (has(permissions, "github.credential")) {
    lines.push("- **Code:** `github.credential` returns a read token for the connected repositories. Use it with `git` or `gh` to read commits and merged pull requests. Merged to the main branch is stronger evidence than a session or a meeting saying something is done.");
  }
  if (has(permissions, "connections.read", "slack")) {
    lines.push("- **Slack:** `connections.list` shows the channels Draft's bot has joined and `connections.read` reads recent messages in one.");
  }
  if (has(permissions, "activity.list")) {
    lines.push("- **What happened in the workspace, and who did it:** `activity.list` with `since` returns runs and events. Each event names its actor: a person, an agent run, or the system. Use `types` to list only some events, such as `context_updated`.");
  }
  if (has(permissions, "people.find")) {
    lines.push("- **People:** `people.find` looks up teammates. `input/people.json` has the roster with ids and status.");
  }
  if (asksQuestions(permissions)) {
    lines.push("- **A question only a person can answer:** `notifications.send` with type `question`, to one person, at most 3 per run. First do all you can yourself. Open and answered questions are in `input/questions.json` when there are any, and in the event log: `activity.list` with `types: [question_asked, question_answered, question_settled, question_retracted]`.");
  } else if (has(permissions, "notifications.send") && has(permissions, "activity.list")) {
    lines.push("- **Questions and answers** are in the event log: `activity.list` with `types: [question_asked, question_answered, question_settled, question_retracted]`. Read them before you ask one.");
  }
  if (context.inputsFrom?.length) {
    lines.push(`- **Earlier steps:** their answers are files under \`${STEP_FILE_PREFIX}<step>/\`. Read the ones your task names: ${context.inputsFrom.map((key) => `\`${STEP_FILE_PREFIX}${key}/\``).join(", ")}. Each file holds one run's answer as JSON with a \`text\` field.`);
  }
  lines.push("", "Status words for product and engineering claims: planned, built on a branch, merged, in prod, in use.");
  return lines.join("\n");
}
