// commands/sessions-control.ts — draft sessions start|send|inspect|interrupt.
// Each command is the MCP tool of the same name; --json prints that tool's answer.

import { randomUUID } from "crypto";
import { callPersonTool, runModeErrorMessage } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

export const SESSIONS_CONTROL_HELP = `${bold("draft sessions")} — start and steer Claude cloud sessions.

usage: draft sessions start "<task>" [--name <name>] [--team <team>] [--harness claude] [--repo <github-url> --branch <b>] [--title <t>] [--model <m>] [--network open] [--cloud-env <name>] [--request-id <id>] [--json]
       draft sessions send <session> "<text>" [--steer] [--watch] [--request-id <id>] [--json]
       draft sessions inspect <session> [--reply-seq <n>] [--reply-offset <n>] [--reply-limit <n>] [--json]
       draft sessions interrupt <session> [--children] [--request-id <id>] [--json]
       draft sessions watch <session> [--json]
       draft sessions answer <session> "<answer>" [--question <request-id>] [--decline] [--json]

  start      Start a Claude cloud session for you. Give the full task: it sees nothing else. Visible to your team.
             --name gives it a short handle (a-z, 0-9, - and _), unique among the sessions you start. A session works
             alone; --team puts it in a named team, and sessions with the same team are told about each other.
             --harness chooses the coding agent. Only claude runs as a started session today; codex and pi are
             refused with an explanation, so commands written now keep working when more are added.
             --cloud-env gives it a cloud environment's variables and destinations (see draft cloud env list).
  send       Message a session you started, your lead or a teammate. It is delivered after the current reply
             unless --steer is set. --watch tells you when its reply is done.
  inspect    Running or idle, open approvals, the last reply, children, teammates and links. Poll this to see when work is done.
             A long reply comes in pages: --reply-offset reads on from where the last page ended, and --reply-seq picks
             the reply a cut note names (default: the latest). --reply-limit sets the page size.
  interrupt  Stop a session's current work. --children stops the sessions it started too.
  watch      Be told when a session's reply to its latest message is done.
  answer     Answer a question a session asked a person, when the person has told you what to say. --question names
             the request when there is more than one. --decline skips it. Approving a tool or a plan is a person's
             decision: ask them or give them the session's link.

<session> is a session id. Inside a Draft session it can also be a name (a session you started or a teammate),
or "parent" for the session that started you. From a terminal, use ids.
A Draft session is told automatically when a session it started finishes a reply or stops for a person's approval
or answer. watch and --watch work only inside a Draft session; from a terminal, poll inspect.
Reuse --request-id to retry without doing the same thing twice. One is made for you when you leave it out.`;

type Spec = { value: string[]; flags: string[]; booleans: string[]; positionals: number };

const SPECS: Record<string, Spec> = {
  start: { value: ["--name", "--team", "--harness", "--repo", "--branch", "--title", "--model", "--network", "--cloud-env", "--request-id"], flags: [], booleans: ["--json"], positionals: 1 },
  send: { value: ["--request-id"], flags: [], booleans: ["--steer", "--watch", "--json"], positionals: 2 },
  inspect: { value: ["--reply-seq", "--reply-offset", "--reply-limit"], flags: [], booleans: ["--json"], positionals: 1 },
  interrupt: { value: ["--request-id"], flags: [], booleans: ["--children", "--json"], positionals: 1 },
  watch: { value: [], flags: [], booleans: ["--json"], positionals: 1 },
  answer: { value: ["--question"], flags: [], booleans: ["--decline", "--json"], positionals: 1 },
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
  const allowed = sub === "answer" ? [1, 2] : [spec.positionals];
  if (!allowed.includes(parsed.positionals.length)) return sub === "start" ? "give the task as one quoted argument" : `expected ${spec.positionals} argument${spec.positionals === 1 ? "" : "s"}`;
  return parsed;
}

function fail(command: string, json: boolean, code: string, message: string, exitCode: number): number {
  if (json) printJsonLine(errorPayload(code, message));
  else console.error(red(`${command}: ${message}`));
  return exitCode;
}

/** The condition a newer backend sends with a session, or null. */
export function conditionOf(value: unknown): { label: string; detail: string | null } | null {
  if (!value || typeof value !== "object") return null;
  const { label, detail } = value as { label?: unknown; detail?: unknown };
  return typeof label === "string" ? { label, detail: typeof detail === "string" ? detail : null } : null;
}

function numberValues(values: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [flag, key] of [["--reply-seq", "reply_seq"], ["--reply-offset", "reply_offset"], ["--reply-limit", "reply_limit"]] as const) {
    if (values[flag] !== undefined) out[key] = Number(values[flag]);
  }
  return out;
}

export function describeControlResult(sub: string, output: Record<string, unknown>): string {
  const str = (key: string) => (typeof output[key] === "string" ? (output[key] as string) : "");
  switch (sub) {
    case "answer":
      return "Answered.";
    case "watch":
      return "Watching. You will be told when its reply is done.";
    case "start":
      return `Started ${str("name") ? `${str("name")} · ` : ""}${str("session_id")}${output.existing === true ? " (already started by this request id)" : ""}\n${str("url")}`;
    case "send":
      return `Sent (${str("state")}).${str("woke") === "cloud_boot" ? " Waking the session." : ""}`;
    case "interrupt": {
      const stopped = Array.isArray(output.stopped) ? output.stopped.length : 0;
      return stopped ? `Stopped ${stopped} session${stopped === 1 ? "" : "s"}.` : "Nothing was running to stop.";
    }
    default: {
      const condition = conditionOf(output.condition);
      const lines = [`${str("name") ? `${str("name")} · ` : ""}${str("title") || "Untitled"}  ${dim(condition?.label ?? str("status"))}  ${str("turn")}`];
      if (condition?.detail) lines.push(condition.detail);
      const undelivered = Array.isArray(output.undelivered) ? (output.undelivered as Array<{ mine?: boolean; line?: string }>) : [];
      if (undelivered.length) lines.push("", ...undelivered.map((input) => `${input.line ?? "Not delivered"}${input.mine ? "" : " (a teammate's message)"}`));
      const team = Array.isArray(output.siblings) ? (output.siblings as Array<{ name?: string; status?: string; doing?: string }>) : [];
      if (team.length) lines.push("", "Teammates:", ...team.map((mate) => `  ${mate.name ?? "unnamed"} (${mate.status ?? ""})${mate.doing ? `: ${mate.doing}` : ""}`));
      if (typeof output.open_approvals === "number" && output.open_approvals > 0) lines.push(`${output.open_approvals} approval${output.open_approvals === 1 ? "" : "s"} waiting`);
      if (str("last_reply")) lines.push("", str("last_reply"));
      if (typeof output.last_reply_next_offset === "number") lines.push(dim(`(more: draft sessions inspect <session> --reply-seq ${output.last_reply_seq} --reply-offset ${output.last_reply_next_offset})`));
      lines.push("", str("url"));
      if (str("last_reply_url")) lines.push(str("last_reply_url"));
      return lines.join("\n");
    }
  }
}

export async function runSessionsControl(sub: "start" | "send" | "inspect" | "interrupt" | "watch" | "answer", args: string[]): Promise<number> {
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
      task: first, request_id: requestId, name: parsed.values["--name"], team: parsed.values["--team"], harness: parsed.values["--harness"], title: parsed.values["--title"], model: parsed.values["--model"], repo: parsed.values["--repo"], branch: parsed.values["--branch"],
      network: parsed.values["--network"], cloud_environment: parsed.values["--cloud-env"],
    }
    : sub === "send" ? { session_id: first, text: second, request_id: requestId, ...(parsed.booleans.has("--steer") ? { steer: true } : {}), ...(parsed.booleans.has("--watch") ? { watch: true } : {}) }
    : sub === "interrupt" ? { session_id: first, request_id: requestId, ...(parsed.booleans.has("--children") ? { children: true } : {}) }
    : sub === "watch" ? { session_id: first }
    : sub === "answer" ? { session_id: first, request_id: parsed.values["--question"], ...(parsed.booleans.has("--decline") ? { decline: true } : {}), ...(second !== undefined ? { answer: second } : {}) }
    : { session_id: first, ...numberValues(parsed.values) };

  const result = await callPersonTool(`sessions.${sub}`, input);
  if (!result.ok) {
    const code = result.toolStatus ? (result.refusal ?? result.code) : result.code;
    const message = result.toolStatus ? (result.message ?? "The call was refused.") : runModeErrorMessage(code) ?? (code === "not_authenticated" ? "Not signed in. Run `draft auth login`." : "Could not reach Draft. Retry shortly.");
    return fail(command, json, code, message, EXIT_OPERATIONAL_ERROR);
  }
  const output = result.output as Record<string, unknown>;
  if (json) printJsonLine(output);
  else console.log(describeControlResult(sub, output));
  return EXIT_SUCCESS;
}
