// commands/activity.ts — draft activity list: what the workspace's agents have run, newest first.
// The command is the MCP tool activity.list; --json prints that tool's answer.

import { callPersonTool, runModeErrorMessage } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

interface ActivityRun {
  id: string;
  kind: "interactive" | "routine" | "synthesis" | "summarization";
  sessionId: string | null;
  routineId: string | null;
  routineTitle: string | null;
  status: string;
  resultSummary: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  /** Present with --expand steps. */
  steps?: Array<{ key: string; status: string; runs: Array<{ documentsChanged: string[]; usage: { costUsd?: number } | null }> }>;
}

const KIND_LABEL: Record<ActivityRun["kind"], string> = {
  routine: "Routine",
  synthesis: "Context update",
  summarization: "Session summaries",
  interactive: "Interactive session",
};

const HELP = `${bold("draft activity")} — what the workspace's agents have run.

usage: draft activity list [--cursor <c>] [--since <time>] [--types <a,b>] [--mine] [--expand steps] [--json]

Lists runs newest first, 50 at a time: routine runs, context updates, session
summaries and interactive sessions, with status, timing and result.

  --cursor <c>   Show older runs: pass the cursor printed after the last page.
  --since <t>    Only runs and events from this ISO time on.
  --types <a,b>  List these workspace event types, such as context_updated,run_result.
                 Each event names its actor: a person, an agent run, or the system.
  --mine         Only the runs and events made on your behalf.
                 File events (file_created, file_edited, file_commented) include seeChange:
                 run its cli command to see exactly what changed.
  --expand steps Nest each run's steps (status, model cost, documents changed) under it.
  --json         Print the answer as JSON, including nextCursor.

For one routine's runs and their transcripts, use \`draft routines runs <id>\`.

Examples:
  draft activity list
  draft activity list --cursor '<cursor from the last page>'
  draft activity list --since 2026-12-01T00:00:00Z --types context_updated
  draft activity list --types file_edited --mine`;

interface ActivityEvent {
  type: string;
  summary: string;
  occurredAt: string;
  actorKind: "person" | "agent" | "system";
  seeChange?: { cli?: string };
}

function duration(run: ActivityRun): string {
  if (!run.startedAt || !run.completedAt) return "";
  const seconds = (new Date(run.completedAt).getTime() - new Date(run.startedAt).getTime()) / 1000;
  return seconds >= 0 ? ` (${seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds / 60)}m`})` : "";
}

function formatEvent(event: ActivityEvent): string {
  const line = `${event.occurredAt}  ${event.type.padEnd(10)}  ${event.summary} ${dim(`(${event.actorKind})`)}`;
  return event.seeChange?.cli ? `${line}\n  ${dim(event.seeChange.cli)}` : line;
}

function formatRun(run: ActivityRun): string {
  const what = run.kind === "routine" ? `${run.routineTitle ?? "Routine"} · routine` : KIND_LABEL[run.kind] ?? run.kind;
  const lines = [`${run.createdAt}  ${run.status.padEnd(10)}  ${what}${duration(run)}`];
  if (run.resultSummary) lines.push(`  ${run.resultSummary}`);
  for (const step of run.steps ?? []) {
    const cost = step.runs.reduce((sum, stepRun) => sum + (stepRun.usage?.costUsd ?? 0), 0);
    const docs = step.runs.flatMap((stepRun) => stepRun.documentsChanged);
    lines.push(`  step ${step.key}  ${step.status}${cost ? `  $${cost.toFixed(2)}` : ""}${docs.length ? `  changed: ${[...new Set(docs)].join(", ")}` : ""}`);
  }
  if (run.kind === "routine" && run.routineId && run.sessionId) lines.push(dim(`  draft routines runs ${run.routineId} --session-id ${run.sessionId}`));
  return lines.join("\n");
}

async function runList(args: string[]): Promise<number> {
  const command = "draft activity list";
  const json = args.includes("--json");
  let cursor: string | undefined;
  let since: string | undefined;
  let types: string[] | undefined;
  let expand = false;
  let mine = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    if (arg === "--mine") {
      mine = true;
      continue;
    }
    if (arg === "--cursor" || arg.startsWith("--cursor=")) {
      cursor = arg.includes("=") ? arg.slice("--cursor=".length) : args[++index];
      if (!cursor) return fail(command, json, "invalid_usage", "--cursor requires a value", EXIT_USAGE_ERROR);
      continue;
    }
    if (arg === "--since" || arg.startsWith("--since=")) {
      since = arg.includes("=") ? arg.slice("--since=".length) : args[++index];
      if (!since) return fail(command, json, "invalid_usage", "--since requires an ISO time", EXIT_USAGE_ERROR);
      continue;
    }
    if (arg === "--types" || arg.startsWith("--types=")) {
      const value = arg.includes("=") ? arg.slice("--types=".length) : args[++index];
      types = value?.split(",").map((type) => type.trim()).filter(Boolean);
      if (!types?.length) return fail(command, json, "invalid_usage", "--types requires event types, separated by commas", EXIT_USAGE_ERROR);
      continue;
    }
    if (arg === "--expand" || arg.startsWith("--expand=")) {
      const value = arg.includes("=") ? arg.slice("--expand=".length) : args[++index];
      if (value !== "steps") return fail(command, json, "invalid_usage", "--expand takes steps", EXIT_USAGE_ERROR);
      expand = true;
      continue;
    }
    return fail(command, json, "invalid_usage", `unexpected argument: ${arg}`, EXIT_USAGE_ERROR);
  }

  const result = await callPersonTool("activity.list", { ...(expand ? { expand: "steps" } : {}), ...(mine ? { mine: true } : {}), ...(cursor ? { cursor } : {}), ...(since ? { since } : {}), ...(types ? { types } : {}) });
  if (!result.ok) {
    const code = result.toolStatus ? (result.refusal ?? result.code) : result.code;
    const message = result.toolStatus ? (result.message ?? "Could not read activity.") : runModeErrorMessage(code) ?? (code === "not_authenticated" ? "Not signed in. Run `draft auth login`." : "Could not reach Draft. Retry shortly.");
    return fail(command, json, code, message, EXIT_OPERATIONAL_ERROR);
  }
  const output = result.output as { runs?: ActivityRun[]; events?: ActivityEvent[]; nextCursor?: string | null };
  if (json) {
    printJsonLine(output as Record<string, unknown>);
    return EXIT_SUCCESS;
  }
  const runs = output.runs ?? [];
  const events = output.events ?? [];
  console.log(runs.length || events.length ? [...runs.map(formatRun), ...events.map(formatEvent)].join("\n") : "No activity yet.");
  if (output.nextCursor) console.log(dim(`Older runs: draft activity list --cursor '${output.nextCursor}'`));
  return EXIT_SUCCESS;
}

function fail(command: string, json: boolean, code: string, message: string, exitCode: number): number {
  if (json) printJsonLine(errorPayload(code, message));
  else console.error(red(`${command}: ${message}`));
  return exitCode;
}

export async function runActivity(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
    console.log(HELP);
    return sub === undefined ? EXIT_USAGE_ERROR : EXIT_SUCCESS;
  }
  if (sub !== "list") {
    console.error(red(`draft activity: unknown subcommand "${sub}". Use list.`));
    return EXIT_USAGE_ERROR;
  }
  return runList(rest);
}
