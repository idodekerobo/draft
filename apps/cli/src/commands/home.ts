// commands/home.ts — draft home needs-you. It is the MCP tool of the same name; --json prints that tool's answer.

import { callPersonTool, runModeErrorMessage } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

const HOME_HELP = `${bold("draft home")} — what needs you.

usage: draft home needs-you [--json]

Lists what needs you now, newest first: open approvals, questions an agent asked you,
your open to-dos, and failed sends from routines you own.`;

type Notification = { id: string; type: string; subject: string; state: string; needs: string | null; createdAt: string };
type NeedsYouRow =
  | { kind: "approval"; sessionId: string; title: string | null; openCount: number; createdAt: string }
  | { kind: "input_request"; id: string; question: string; createdAt: string }
  | { kind: "notification"; notification: Notification; createdAt: string }
  | { kind: "connection_attention"; provider: string; status: string; createdAt: string }
  | { kind: "failed_delivery"; subject: string; channel: string; status: string; createdAt: string };

function fail(command: string, json: boolean, code: string, message: string, exitCode: number): number {
  if (json) printJsonLine(errorPayload(code, message));
  else console.error(red(`${command}: ${message}`));
  return exitCode;
}

async function call(command: string, json: boolean, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown> | number> {
  const result = await callPersonTool(tool, input);
  if (result.ok) return result.output as Record<string, unknown>;
  const code = result.toolStatus ? (result.refusal ?? result.code) : result.code;
  const message = result.toolStatus ? (result.message ?? "The call was refused.") : runModeErrorMessage(code) ?? (code === "not_authenticated" ? "Not signed in. Run `draft auth login`." : "Could not reach Draft. Retry shortly.");
  return fail(command, json, code, message, EXIT_OPERATIONAL_ERROR);
}

function describeRow(row: NeedsYouRow): string {
  switch (row.kind) {
    case "approval": return `Approval  ${row.title ?? "A session"} (${row.openCount} waiting)  ${dim(`draft sessions read ${row.sessionId}`)}`;
    case "input_request": return `Question  ${row.question}`;
    case "notification": return `${row.notification.type === "todo_routed" ? "To-do" : "Action"}  ${row.notification.subject}  ${dim(row.notification.id)}`;
    case "connection_attention": return `Reconnect  ${row.provider} (${row.status})  ${dim(`draft connections connect --provider ${row.provider}`)}`;
    case "failed_delivery": return `Failed send  ${row.subject} (${row.channel}: ${row.status})`;
  }
}

export async function runHome(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
    console.log(HOME_HELP);
    return sub === undefined ? EXIT_USAGE_ERROR : EXIT_SUCCESS;
  }
  const command = "draft home needs-you";
  const json = rest.includes("--json");
  if (sub !== "needs-you" || rest.some((arg) => arg !== "--json")) {
    console.error(red(`draft home: use "needs-you [--json]".`));
    return EXIT_USAGE_ERROR;
  }
  const output = await call(command, json, "home.needs_you", {});
  if (typeof output === "number") return output;
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  const { count = 0, rows = [] } = output as { count?: number; rows?: NeedsYouRow[] };
  console.log(count ? `${count} need${count === 1 ? "s" : ""} you:\n${rows.map(describeRow).join("\n")}` : "Nothing needs you right now.");
  return EXIT_SUCCESS;
}
