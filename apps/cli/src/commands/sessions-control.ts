// commands/sessions-control.ts — draft sessions start|send|inspect|interrupt.
// Each command is the MCP tool of the same name; --json prints that tool's answer.

import { randomUUID } from "crypto";
import { callPersonTool, runModeErrorMessage } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

export const SESSIONS_CONTROL_HELP = `${bold("draft sessions")} — start and steer Claude cloud sessions.

usage: draft sessions start "<task>" [--repo <github-url> --branch <b>] [--title <t>] [--model <m>] [--network open] [--request-id <id>] [--json]
       draft sessions send <session-id> "<text>" [--steer] [--request-id <id>] [--json]
       draft sessions inspect <session-id> [--json]
       draft sessions interrupt <session-id> [--children] [--request-id <id>] [--json]

  start      Start a Claude cloud session for you. Give the full task: it sees nothing else. Visible to your team.
  send       Message one of your sessions. It is delivered after the current reply unless --steer is set.
  inspect    Running or idle, open approvals, the last reply, and links. Poll this to see when work is done.
  interrupt  Stop a session's current work. --children stops the sessions it started too.

Reuse --request-id to retry without doing the same thing twice. One is made for you when you leave it out.`;

type Spec = { value: string[]; flags: string[]; booleans: string[]; positionals: number };

const SPECS: Record<string, Spec> = {
  start: { value: ["--repo", "--branch", "--title", "--model", "--network", "--request-id"], flags: [], booleans: ["--json"], positionals: 1 },
  send: { value: ["--request-id"], flags: [], booleans: ["--steer", "--json"], positionals: 2 },
  inspect: { value: [], flags: [], booleans: ["--json"], positionals: 1 },
  interrupt: { value: ["--request-id"], flags: [], booleans: ["--children", "--json"], positionals: 1 },
};

type Parsed = { positionals: string[]; values: Record<string, string>; booleans: Set<string> };

export function parseControlArgs(sub: string, args: string[]): Parsed | string {
  const spec = SPECS[sub]!;
  const parsed: Parsed = { positionals: [], values: {}, booleans: new Set() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (spec.value.includes(name)) {
      const value = inline ?? args[++i];
      if (value === undefined) return `${name} needs a value`;
      parsed.values[name] = value;
    } else if (spec.booleans.includes(arg)) {
      parsed.booleans.add(arg);
    } else if (arg.startsWith("--")) {
      return `unknown option ${arg}`;
    } else {
      parsed.positionals.push(arg);
    }
  }
  if (parsed.positionals.length !== spec.positionals) return sub === "start" ? "give the task as one quoted argument" : `expected ${spec.positionals} argument${spec.positionals === 1 ? "" : "s"}`;
  return parsed;
}

function fail(command: string, json: boolean, code: string, message: string, exitCode: number): number {
  if (json) printJsonLine(errorPayload(code, message));
  else console.error(red(`${command}: ${message}`));
  return exitCode;
}

function describe(sub: string, output: Record<string, unknown>): string {
  const str = (key: string) => (typeof output[key] === "string" ? (output[key] as string) : "");
  switch (sub) {
    case "start":
      return `Started ${str("session_id")}${output.existing === true ? " (already started by this request id)" : ""}\n${str("url")}`;
    case "send":
      return `Sent (${str("state")}).${str("woke") === "cloud_boot" ? " Waking the session." : ""}`;
    case "interrupt": {
      const stopped = Array.isArray(output.stopped) ? output.stopped.length : 0;
      return stopped ? `Stopped ${stopped} session${stopped === 1 ? "" : "s"}.` : "Nothing was running to stop.";
    }
    default: {
      const lines = [`${str("title") || "Untitled"}  ${dim(str("status"))}  ${str("turn")}`];
      if (typeof output.open_approvals === "number" && output.open_approvals > 0) lines.push(`${output.open_approvals} approval${output.open_approvals === 1 ? "" : "s"} waiting`);
      if (str("last_reply")) lines.push("", str("last_reply"));
      lines.push("", str("url"));
      if (str("last_reply_url")) lines.push(str("last_reply_url"));
      return lines.join("\n");
    }
  }
}

export async function runSessionsControl(sub: "start" | "send" | "inspect" | "interrupt", args: string[]): Promise<number> {
  const command = `draft sessions ${sub}`;
  const json = args.includes("--json");
  if (args.includes("--help") || args.includes("-h")) {
    console.log(SESSIONS_CONTROL_HELP);
    return EXIT_SUCCESS;
  }
  const parsed = parseControlArgs(sub, args);
  if (typeof parsed === "string") return fail(command, json, "invalid_usage", parsed, EXIT_USAGE_ERROR);
  const requestId = parsed.values["--request-id"] ?? randomUUID();
  const [first, second] = parsed.positionals;
  const input: Record<string, unknown> =
    sub === "start" ? {
      task: first, request_id: requestId, title: parsed.values["--title"], model: parsed.values["--model"], repo: parsed.values["--repo"], branch: parsed.values["--branch"],
      network: parsed.values["--network"],
    }
    : sub === "send" ? { session_id: first, text: second, request_id: requestId, ...(parsed.booleans.has("--steer") ? { steer: true } : {}) }
    : sub === "interrupt" ? { session_id: first, request_id: requestId, ...(parsed.booleans.has("--children") ? { children: true } : {}) }
    : { session_id: first };

  const result = await callPersonTool(`sessions.${sub}`, input);
  if (!result.ok) {
    const code = result.toolStatus ? (result.refusal ?? result.code) : result.code;
    const message = result.toolStatus ? (result.message ?? "The call was refused.") : runModeErrorMessage(code) ?? (code === "not_authenticated" ? "Not signed in. Run `draft auth login`." : "Could not reach Draft. Retry shortly.");
    return fail(command, json, code, message, EXIT_OPERATIONAL_ERROR);
  }
  const output = result.output as Record<string, unknown>;
  if (json) printJsonLine(output);
  else console.log(describe(sub, output));
  return EXIT_SUCCESS;
}
