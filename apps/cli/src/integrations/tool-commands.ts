// integrations/tool-commands.ts — draft connections read | post | join | leave | disconnect.
// Each command calls one connections.* tool. The provider is a flag, and flag names match the tool's input fields.

import { HOSTED_CONNECTION_PROVIDERS, SERVICE_CLI_PROVIDERS, type ServiceCliProvider } from "draft-core/integrations/hosted-connections";
import { callPersonTool, runModeErrorMessage, type ToolCallResult } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { dim, red } from "../utils/output.ts";
import { isInteractiveTerminal, toBackendProvider, type ConnectCliProvider } from "./agent.ts";
import { channelSelector, type ChannelSelector } from "./channel-select.ts";
import { PROVIDER_LABELS } from "./types.ts";

/** "connect" names are what a provider is connected as. "service" adds Gmail, Google Calendar and Google Drive, which connect together as google. */
type ProviderScope = "connect" | "service";
const PROVIDER_NAMES: Record<ProviderScope, readonly string[]> = { connect: HOSTED_CONNECTION_PROVIDERS, service: SERVICE_CLI_PROVIDERS };
const providerList = (scope: ProviderScope) => PROVIDER_NAMES[scope].join(", ");

type FlagKind = "value" | "boolean";
interface ParsedFlags {
  values: Record<string, string>;
  flags: Set<string>;
  error?: string;
}

/** Takes `--name value` and `--name=value` flags. Anything else, a repeated flag, or a missing value is an error. */
function parseFlags(args: readonly string[], specs: Record<string, FlagKind>): ParsedFlags {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const kind = specs[name];
    if (!kind) return { values, flags, error: arg.startsWith("-") ? `unknown flag: ${name}` : `unexpected argument: ${arg}. Flags take their value after the name, for example --provider slack` };
    if (flags.has(name)) return { values, flags, error: `${name} was given twice` };
    flags.add(name);
    if (kind === "boolean") {
      if (inline !== undefined) return { values, flags, error: `${name} takes no value` };
      continue;
    }
    const value = inline ?? args[++index];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) return { values, flags, error: `${name} requires a value` };
    values[name] = value;
  }
  return { values, flags };
}

/** Removes one `--name value` flag from the arguments and returns its value. The rest go on to the command's own parser. */
export function takeValueFlag(args: readonly string[], name: string): { value?: string; rest: string[]; error?: string } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg !== name && !arg.startsWith(`${name}=`)) {
      rest.push(arg);
      continue;
    }
    if (value !== undefined) return { rest, error: `${name} was given twice` };
    const next = arg === name ? args[++index] : arg.slice(name.length + 1);
    if (next === undefined || next === "" || next.startsWith("--")) return { rest, error: `${name} requires a value` };
    value = next;
  }
  return { value, rest };
}

/** Takes `--provider <name>` out of the arguments and checks it names a provider. */
export function takeProviderFlag(args: readonly string[], scope: ProviderScope = "service"): { provider?: ServiceCliProvider; rest: string[]; error?: string } {
  const taken = takeValueFlag(args, "--provider");
  if (taken.error) return { rest: taken.rest, error: taken.error };
  if (taken.value === undefined) return { rest: taken.rest };
  if (!PROVIDER_NAMES[scope].includes(taken.value)) {
    const together = scope === "connect" && (taken.value === "gmail" || taken.value === "google-drive" || taken.value === "google-calendar") ? " Gmail, Google Calendar and Google Drive connect together: use --provider google." : "";
    return { rest: taken.rest, error: `unknown provider "${taken.value}". Providers: ${providerList(scope)}.${together}` };
  }
  return { provider: taken.value as ServiceCliProvider, rest: taken.rest };
}

function fail(command: string, json: boolean, code: string, message: string, exitCode: number, action?: string): number {
  if (json) printJsonLine(errorPayload(code, message, action));
  else console.error(red(`${command}: ${message}${action ? ` Run \`${action}\`.` : ""}`));
  return exitCode;
}

function usage(command: string, json: boolean, message: string): number {
  return fail(command, json, "invalid_usage", `${message}. See \`${command} --help\`.`, EXIT_USAGE_ERROR);
}

export const usageError = usage;

function toolFailure(command: string, json: boolean, result: Extract<ToolCallResult, { ok: false }>): number {
  if (result.toolStatus) return fail(command, json, result.refusal ?? result.code, result.message ?? "The request did not work.", EXIT_OPERATIONAL_ERROR);
  const notSignedIn = result.code === "not_authenticated";
  const message = runModeErrorMessage(result.code) ?? (notSignedIn ? "Not signed in." : "Could not reach Draft. Retry shortly.");
  return fail(command, json, result.code, message, EXIT_OPERATIONAL_ERROR, notSignedIn ? "draft auth login" : undefined);
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function requireProvider(command: string, json: boolean, parsed: ParsedFlags, scope: "connect"): ConnectCliProvider | number;
function requireProvider(command: string, json: boolean, parsed: ParsedFlags, scope?: "service"): ServiceCliProvider | number;
function requireProvider(command: string, json: boolean, parsed: ParsedFlags, scope: ProviderScope = "service"): ServiceCliProvider | number {
  const provider = parsed.values["--provider"];
  if (!provider) return usage(command, json, `--provider is required (${providerList(scope)})`);
  if (!PROVIDER_NAMES[scope].includes(provider)) return usage(command, json, `unknown provider "${provider}". Providers: ${providerList(scope)}`);
  return provider as ServiceCliProvider;
}

function formatTime(ts: unknown): string {
  const seconds = typeof ts === "string" ? Number(ts) : typeof ts === "number" ? ts : NaN;
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
}

type FieldKind = "string" | "int" | "include";
type FlagTable = Record<string, readonly [field: string, kind: FieldKind]>;

/** Each flag is the kebab-case of the tool field it fills. */
const READ_FLAGS: FlagTable = {
  "--channel": ["channel", "string"],
  "--limit": ["limit", "int"],
  "--message-id": ["messageId", "string"],
  "--thread-id": ["threadId", "string"],
  "--attachment-id": ["attachmentId", "string"],
  "--file-id": ["fileId", "string"],
  "--range": ["range", "string"],
  "--version": ["version", "string"],
  "--as-of": ["asOf", "string"],
  "--include": ["include", "include"],
  "--max-bytes": ["maxBytes", "int"],
  "--cursor": ["cursor", "string"],
  "--meeting-id": ["meetingId", "string"],
  "--content": ["content", "string"],
  "--from-time": ["fromTime", "string"],
  "--event-id": ["eventId", "string"],
  "--calendar-id": ["calendarId", "string"],
};

const SEARCH_FLAGS: FlagTable = {
  "--query": ["query", "string"],
  "--since": ["since", "string"],
  "--until": ["until", "string"],
  "--limit": ["limit", "int"],
  "--cursor": ["cursor", "string"],
  "--file-id": ["fileId", "string"],
  "--content": ["content", "string"],
  "--calendar-id": ["calendarId", "string"],
};

/** Turns the flags given into tool fields, or says what is wrong with one. */
function readFields(parsed: ParsedFlags, table: FlagTable): Record<string, unknown> | string {
  const fields: Record<string, unknown> = {};
  for (const [flag, [field, kind]] of Object.entries(table)) {
    const value = parsed.values[flag];
    if (value === undefined) continue;
    if (kind === "int") {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1) return `${flag} must be a whole number of 1 or more`;
      fields[field] = number;
    } else if (kind === "include") {
      const items = value.split(",").map((item) => item.trim());
      if (!items.length || items.some((item) => item !== "versions" && item !== "diff")) return `${flag} takes versions, diff or both`;
      fields[field] = [...new Set(items)];
    } else {
      fields[field] = value;
    }
  }
  return fields;
}

/** The command that fetches the next page: the flags given, with the cursor swapped. */
function moreCommand(command: string, parsed: ParsedFlags, cursor: string): string {
  const kept = Object.entries(parsed.values).filter(([flag]) => flag !== "--cursor" && flag !== "--json");
  const withBooleans = [...parsed.flags].filter((flag) => flag === "--include-history");
  const quote = (value: string) => (/^[\w@.:/-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);
  return [command, ...kept.map(([flag, value]) => `${flag} ${quote(value)}`), ...withBooleans, `--cursor ${quote(cursor)}`].join(" ");
}

export async function runConnectionsRead(args: string[]): Promise<number> {
  const command = "draft connections read";
  const json = args.includes("--json");
  const specs: Record<string, FlagKind> = { "--provider": "value", "--json": "boolean" };
  for (const flag of Object.keys(READ_FLAGS)) specs[flag] = "value";
  const parsed = parseFlags(args, specs);
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed);
  if (typeof provider === "number") return provider;
  const channel = parsed.values["--channel"];
  if (provider === "slack" && !channel) return usage(command, json, "--channel is required");
  const fields = readFields(parsed, READ_FLAGS);
  if (typeof fields === "string") return usage(command, json, fields);
  if (provider === "slack" && fields.limit !== undefined && (fields.limit as number) > 50) return usage(command, json, "--limit must be a whole number from 1 to 50");

  const result = await callPersonTool("connections.read", { provider: toBackendProvider(provider), ...fields });
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  if (provider !== "slack") {
    console.log(JSON.stringify(output, null, 2));
    if (typeof output.nextCursor === "string") console.log(dim(`More: ${moreCommand(command, parsed, output.nextCursor)}`));
    return EXIT_SUCCESS;
  }
  const resolved = record(output.channel);
  console.log(`#${String(resolved?.name ?? channel)}${resolved?.id ? ` ${dim(`(${String(resolved.id)})`)}` : ""}`);
  const messages = Array.isArray(output.messages) ? output.messages : [];
  if (!messages.length) console.log("No messages.");
  for (const entry of messages) {
    const message = record(entry) ?? {};
    const who = typeof message.user === "string" ? message.user : typeof message.username === "string" ? message.username : "bot";
    console.log(`${formatTime(message.ts)}  ${who}: ${String(message.text ?? "")}`);
  }
  if (output.has_more === true) console.log(dim("More messages exist. Read more with --limit (up to 50)."));
  return EXIT_SUCCESS;
}

const oneLine = (value: unknown, max: number) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export async function runConnectionsSearch(args: string[]): Promise<number> {
  const command = "draft connections search";
  const json = args.includes("--json");
  const specs: Record<string, FlagKind> = { "--provider": "value", "--json": "boolean", "--include-history": "boolean" };
  for (const flag of Object.keys(SEARCH_FLAGS)) specs[flag] = "value";
  const parsed = parseFlags(args, specs);
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed);
  if (typeof provider === "number") return provider;
  if (!parsed.values["--query"] && provider !== "fireflies" && provider !== "granola" && provider !== "google-calendar") return usage(command, json, "--query is required");
  const fields = readFields(parsed, SEARCH_FLAGS);
  if (typeof fields === "string") return usage(command, json, fields);
  if (fields.limit !== undefined && (fields.limit as number) > 50) return usage(command, json, "--limit must be a whole number from 1 to 50");

  const result = await callPersonTool("connections.search", { provider: toBackendProvider(provider), ...fields, ...(parsed.flags.has("--include-history") ? { includeHistory: true } : {}) });
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  const results = Array.isArray(output.results) ? output.results : [];
  if (!results.length) console.log("No results.");
  for (const entry of results) {
    const hit = record(entry) ?? {};
    const where = provider === "google-calendar" ? `${String(hit.id ?? "")}, --calendar-id ${String(hit.calendarId ?? "")}` : String(hit.id ?? "");
    console.log(`${oneLine(hit.date, 16).padEnd(16)}  ${oneLine(hit.title, 60)}  ${dim(oneLine(hit.snippet, 80))}  ${dim(`(${where})`)}`);
  }
  if (typeof output.nextCursor === "string") console.log(dim(`More: ${moreCommand(command, parsed, output.nextCursor)}`));
  return EXIT_SUCCESS;
}

async function readText(value: string): Promise<string> {
  return value === "-" ? (await Bun.stdin.text()).replace(/\n$/, "") : value;
}

export async function runConnectionsPost(args: string[]): Promise<number> {
  const command = "draft connections post";
  const json = args.includes("--json");
  const parsed = parseFlags(args, { "--provider": "value", "--channel": "value", "--file-id": "value", "--comment-id": "value", "--text": "value", "--json": "boolean" });
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed);
  if (typeof provider === "number") return provider;
  const channel = parsed.values["--channel"];
  const fileId = parsed.values["--file-id"];
  const commentId = parsed.values["--comment-id"];
  const drive = provider === "google-drive";
  if (drive && !fileId) return usage(command, json, "--file-id is required");
  if (!drive && !channel) return usage(command, json, "--channel is required");
  if (drive && channel) return usage(command, json, "Google Drive takes --file-id, not --channel");
  if (!drive && (fileId || commentId)) return usage(command, json, "--file-id and --comment-id are for Google Drive");
  const rawText = parsed.values["--text"];
  if (rawText === undefined) return usage(command, json, "--text is required (use --text - to read it from stdin)");
  const text = await readText(rawText);
  if (!text.trim()) return usage(command, json, "the message is empty");

  const target = drive ? { fileId, ...(commentId ? { commentId } : {}) } : { channel };
  const result = await callPersonTool("connections.post", { provider: toBackendProvider(provider), ...target, text });
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  if (drive) {
    console.log(`${commentId ? "Replied to the comment" : "Commented"} on ${String(output.title ?? fileId)}.`);
    printSeeChange(output);
    return EXIT_SUCCESS;
  }
  console.log(`Posted in #${String(record(output.channel)?.name ?? channel)}.`);
  return EXIT_SUCCESS;
}

/** The call that shows what a write changed, when the write stored a version. */
function printSeeChange(output: Record<string, unknown>): void {
  if (typeof output.warning === "string") console.error(output.warning);
  const cli = record(output.seeChange)?.cli;
  if (typeof cli === "string") console.log(dim(`See the change: ${cli}`));
}

export async function runConnectionsCreate(args: string[]): Promise<number> {
  const command = "draft connections create";
  const json = args.includes("--json");
  const parsed = parseFlags(args, { "--provider": "value", "--type": "value", "--title": "value", "--folder-id": "value", "--content": "value", "--values": "value", "--json": "boolean", ...CALENDAR_EVENT_FLAGS });
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed);
  if (typeof provider === "number") return provider;
  if (provider === "google-calendar") return runCalendarCreate(command, json, parsed);
  const type = parsed.values["--type"];
  const title = parsed.values["--title"];
  const folderId = parsed.values["--folder-id"];
  if (type !== "doc" && type !== "sheet") return usage(command, json, "--type is required: doc or sheet");
  if (!title) return usage(command, json, "--title is required");
  if (!folderId) return usage(command, json, "--folder-id is required");
  const rawContent = parsed.values["--content"];
  const rawValues = parsed.values["--values"];
  if (type === "doc" && rawValues !== undefined) return usage(command, json, "a Doc takes --content, not --values");
  if (type === "sheet" && rawContent !== undefined) return usage(command, json, "a Sheet takes --values, not --content");
  if (rawContent === "-" && rawValues === "-") return usage(command, json, "only one flag may read stdin");
  let values: unknown;
  if (rawValues !== undefined) {
    try {
      values = JSON.parse(await readText(rawValues));
    } catch {
      return usage(command, json, "--values must be JSON: rows of cells, for example '[[\"Name\",\"Owner\"],[\"Q4\",\"Ana\"]]'");
    }
    if (!Array.isArray(values) || values.some((row) => !Array.isArray(row))) return usage(command, json, "--values must be an array of rows");
  }
  const content = rawContent === undefined ? undefined : await readText(rawContent);

  const result = await callPersonTool("connections.create", {
    provider: toBackendProvider(provider), type, title, folderId,
    ...(content !== undefined ? { content } : {}),
    ...(values !== undefined ? { values } : {}),
  });
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  console.log(`Created ${type === "doc" ? "Doc" : "Sheet"} ${String(output.title ?? title)}${typeof output.url === "string" ? `: ${output.url}` : ""}`);
  console.log(dim(`File id: ${String(output.fileId ?? "")}`));
  printSeeChange(output);
  return EXIT_SUCCESS;
}

async function readJsonGrid(flag: string, raw: string): Promise<string[][] | string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readText(raw));
  } catch {
    return `${flag} must be JSON: rows of cells, for example '[["a","b"],["c","d"]]'`;
  }
  if (!Array.isArray(parsed) || parsed.some((row) => !Array.isArray(row))) return `${flag} must be an array of rows`;
  return parsed.map((row: unknown[]) => row.map((cell) => String(cell ?? "")));
}

export async function runConnectionsEdit(args: string[]): Promise<number> {
  const command = "draft connections edit";
  const json = args.includes("--json");
  const parsed = parseFlags(args, {
    "--provider": "value", "--file-id": "value", "--old-text": "value", "--new-text": "value", "--append-text": "value",
    "--range": "value", "--values": "value", "--expected": "value", "--append": "boolean", "--suggest": "boolean", "--json": "boolean",
    ...CALENDAR_EVENT_FLAGS, "--event-id": "value", "--scope": "value", "--response": "value", "--add-attendees": "value", "--remove-attendees": "value",
  });
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed);
  if (typeof provider === "number") return provider;
  if (provider === "google-calendar") return runCalendarEdit(command, json, parsed);
  if (provider !== "google-drive") return usage(command, json, "edit is for google-drive and google-calendar");
  const fileId = parsed.values["--file-id"];
  if (!fileId) return usage(command, json, "--file-id is required");
  const stdin = ["--old-text", "--new-text", "--append-text", "--values", "--expected"].filter((flag) => parsed.values[flag] === "-");
  if (stdin.length > 1) return usage(command, json, `only one flag may read stdin: ${stdin.join(", ")}`);

  const body: Record<string, unknown> = { provider: toBackendProvider(provider), fileId };
  for (const [flag, field] of [["--old-text", "oldText"], ["--new-text", "newText"], ["--append-text", "appendText"], ["--range", "range"]] as const) {
    const raw = parsed.values[flag];
    if (raw !== undefined) body[field] = flag === "--range" ? raw : await readText(raw);
  }
  for (const [flag, field] of [["--values", "values"], ["--expected", "expected"]] as const) {
    const raw = parsed.values[flag];
    if (raw === undefined) continue;
    const grid = await readJsonGrid(flag, raw);
    if (typeof grid === "string") return usage(command, json, grid);
    body[field] = grid;
  }
  if (parsed.flags.has("--append")) body.append = true;
  if (parsed.flags.has("--suggest")) body.suggest = true;

  const result = await callPersonTool("connections.edit", body);
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  const change = record(output.change);
  const what = output.kind === "sheet" ? `${String(change?.cellsChanged ?? 0)} cells in ${String(output.range ?? "")}` : output.suggest ? "a suggestion" : `${String(change?.charsRemoved ?? 0)} characters replaced by ${String(change?.charsAdded ?? 0)}`;
  console.log(`Edited ${String(output.title ?? fileId)}: ${what}.`);
  printSeeChange(output);
  return EXIT_SUCCESS;
}

const CALENDAR_EVENT_FLAGS: Record<string, FlagKind> = {
  "--start": "value", "--end": "value", "--time-zone": "value", "--all-day": "boolean", "--attendees": "value", "--location": "value",
  "--description": "value", "--meet": "boolean", "--recurrence": "value", "--calendar-id": "value", "--email-guests": "boolean",
};

const splitList = (value: string | undefined): string[] | undefined => (value === undefined ? undefined : value.split(",").map((item) => item.trim()).filter(Boolean));

/** The flags a calendar create and edit share, as tool fields. */
async function calendarFields(parsed: ParsedFlags): Promise<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  for (const [flag, field] of [["--start", "start"], ["--end", "end"], ["--time-zone", "timeZone"], ["--location", "location"], ["--calendar-id", "calendarId"]] as const) {
    if (parsed.values[flag] !== undefined) fields[field] = parsed.values[flag];
  }
  if (parsed.values["--description"] !== undefined) fields.description = await readText(parsed.values["--description"]);
  if (parsed.flags.has("--all-day")) fields.allDay = true;
  if (parsed.flags.has("--meet")) fields.meet = true;
  if (parsed.flags.has("--email-guests")) fields.emailGuests = true;
  return fields;
}

function printCalendarNotes(output: Record<string, unknown>): void {
  for (const key of ["note", "guestNote"]) if (typeof output[key] === "string") console.log(dim(String(output[key])));
}

const eventLine = (output: Record<string, unknown>): string => {
  const event = record(output.event) ?? {};
  return `${String(event.title ?? "")} ${dim(`(${String(event.id ?? "")}, --calendar-id ${String(event.calendarId ?? "")})`)}`;
};

async function runCalendarCreate(command: string, json: boolean, parsed: ParsedFlags): Promise<number> {
  const title = parsed.values["--title"];
  if (parsed.values["--type"] !== "event") return usage(command, json, "--type is required: event");
  if (!title) return usage(command, json, "--title is required");
  if (!parsed.values["--start"]) return usage(command, json, "--start is required");
  if (parsed.values["--folder-id"] || parsed.values["--content"] || parsed.values["--values"]) return usage(command, json, "--folder-id, --content and --values are for Google Drive");
  const body: Record<string, unknown> = { provider: "google_calendar", type: "event", title, ...(await calendarFields(parsed)) };
  const attendees = splitList(parsed.values["--attendees"]);
  if (attendees) body.attendees = attendees;
  if (parsed.values["--recurrence"] !== undefined) body.recurrence = parsed.values["--recurrence"].split(";;").map((line) => line.trim()).filter(Boolean);
  const result = await callPersonTool("connections.create", body);
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  console.log(`Created ${eventLine(output)}`);
  const link = record(output.event)?.link;
  if (typeof link === "string") console.log(dim(link));
  printCalendarNotes(output);
  return EXIT_SUCCESS;
}

async function runCalendarEdit(command: string, json: boolean, parsed: ParsedFlags): Promise<number> {
  const eventId = parsed.values["--event-id"];
  if (!eventId) return usage(command, json, "--event-id is required");
  if (parsed.values["--file-id"] || parsed.values["--old-text"] || parsed.values["--new-text"] || parsed.values["--append-text"] || parsed.values["--range"] || parsed.values["--values"]) return usage(command, json, "--file-id, --old-text, --new-text, --append-text, --range and --values are for Google Drive");
  const scope = parsed.values["--scope"];
  if (scope !== undefined && scope !== "this" && scope !== "series" && scope !== "following") return usage(command, json, "--scope takes this, series or following");
  const response = parsed.values["--response"];
  if (response !== undefined && response !== "accepted" && response !== "declined" && response !== "tentative") return usage(command, json, "--response takes accepted, declined or tentative");
  const body: Record<string, unknown> = { provider: "google_calendar", eventId, ...(await calendarFields(parsed)) };
  if (parsed.values["--title"] !== undefined) body.title = parsed.values["--title"];
  if (scope) body.scope = scope;
  if (response) body.response = response;
  const add = splitList(parsed.values["--add-attendees"]);
  const remove = splitList(parsed.values["--remove-attendees"]);
  if (add) body.addAttendees = add;
  if (remove) body.removeAttendees = remove;
  const result = await callPersonTool("connections.edit", body);
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  console.log(response ? `Answered ${response}: ${eventLine(output)}` : `Changed ${eventLine(output)}`);
  printCalendarNotes(output);
  return EXIT_SUCCESS;
}

export async function runConnectionsDelete(args: string[]): Promise<number> {
  const command = "draft connections delete";
  const json = args.includes("--json");
  const parsed = parseFlags(args, { "--provider": "value", "--event-id": "value", "--calendar-id": "value", "--scope": "value", "--email-guests": "boolean", "--json": "boolean" });
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed);
  if (typeof provider === "number") return provider;
  if (provider !== "google-calendar") return usage(command, json, "delete is for google-calendar");
  const eventId = parsed.values["--event-id"];
  if (!eventId) return usage(command, json, "--event-id is required");
  const scope = parsed.values["--scope"];
  if (scope !== undefined && scope !== "this" && scope !== "series" && scope !== "following") return usage(command, json, "--scope takes this, series or following");
  const result = await callPersonTool("connections.delete", {
    provider: "google_calendar", eventId,
    ...(parsed.values["--calendar-id"] ? { calendarId: parsed.values["--calendar-id"] } : {}),
    ...(scope ? { scope } : {}),
    ...(parsed.flags.has("--email-guests") ? { emailGuests: true } : {}),
  });
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  if (json) {
    printJsonLine(output);
    return EXIT_SUCCESS;
  }
  console.log(output.declined === true ? "Declined the event and removed it from your calendar." : "Deleted.");
  printCalendarNotes(output);
  return EXIT_SUCCESS;
}

export async function runConnectionsDisconnect(args: string[]): Promise<number> {
  const command = "draft connections disconnect";
  const json = args.includes("--json");
  const parsed = parseFlags(args, { "--provider": "value", "--workspace-key": "boolean", "--yes": "boolean", "--json": "boolean" });
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed, "connect");
  if (typeof provider === "number") return provider;
  const workspaceKey = parsed.flags.has("--workspace-key");
  if (workspaceKey && provider !== "granola") return usage(command, json, "--workspace-key applies to granola only");
  if (provider === "claude-code") return fail(command, json, "not_supported", "Claude Code sessions are not disconnected through Draft.", EXIT_OPERATIONAL_ERROR);

  const confirmed = parsed.flags.has("--yes");
  const result = await callPersonTool("connections.disconnect", {
    provider: toBackendProvider(provider),
    ...(provider === "granola" ? { accountKind: workspaceKey ? "workspace" : "personal" } : {}),
    ...(confirmed ? { confirm: true } : {}),
  });
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  const message = typeof output.message === "string" ? output.message : "";

  if (output.status === "confirmation_required") {
    const again = `draft connections disconnect --provider ${provider}${workspaceKey ? " --workspace-key" : ""} --yes`;
    if (json) printJsonLine({ ...output, provider, confirm_with: again });
    else console.error(`${message.replace(/ To go ahead, call connections\.disconnect again with .*$/, "")}\nTo go ahead, run: ${again}`);
    return EXIT_OPERATIONAL_ERROR;
  }
  if (output.status === "disconnected") {
    if (json) printJsonLine({ status: "disconnected", provider });
    else console.log(`Disconnected: ${PROVIDER_LABELS[provider]}.`);
    return EXIT_SUCCESS;
  }
  if (json) printJsonLine({ ...output, provider });
  else console.log(message || `${PROVIDER_LABELS[provider]} is not connected.`);
  return EXIT_SUCCESS;
}

export interface ChannelChangeDeps {
  callTool: typeof callPersonTool;
  interactive(): boolean;
  selector: ChannelSelector;
}

const defaultChangeDeps: ChannelChangeDeps = { callTool: callPersonTool, interactive: isInteractiveTerminal, selector: channelSelector };

const PICKER_PAGE = 100;

/** Asks a person which of the biggest public channels the bot is not in yet to join. An empty answer means none. */
async function pickChannelsToJoin(command: string, json: boolean, provider: ServiceCliProvider, deps: ChannelChangeDeps): Promise<string[] | number> {
  const listed = await deps.callTool("connections.list", { provider: toBackendProvider(provider), available: true, limit: PICKER_PAGE });
  if (!listed.ok) return toolFailure(command, json, listed);
  const entry = record((record(listed.output)?.connections as unknown[] | undefined)?.[0]);
  const page = record(entry?.available);
  const channels = (Array.isArray(page?.channels) ? page.channels : []).map((raw) => record(raw) ?? {});
  if (!page) return fail(command, json, "request_failed", String(entry?.availableError ?? "Could not list the channels."), EXIT_OPERATIONAL_ERROR);
  const notIn = channels.filter((channel) => channel.joined !== true);
  if (notIn.length === 0) {
    console.log("The bot is already in every channel listed.");
    return [];
  }
  if (page.nextCursor) console.error(dim(`Showing the ${PICKER_PAGE} biggest channels. For another, name it: ${command} --provider ${provider} --channel '#name'`));
  const picked = await deps.selector.select(notIn.map((channel) => ({ id: String(channel.id), name: String(channel.name), memberCount: Number(channel.memberCount ?? 0), isMember: false })));
  if (picked === null) return usage(command, json, `could not read a choice from the terminal. Name the channels with --channel`);
  return picked;
}

async function runChannelChange(args: string[], verb: "join" | "leave", deps: ChannelChangeDeps): Promise<number> {
  const command = `draft connections ${verb}`;
  const json = args.includes("--json");
  const parsed = parseFlags(args, { "--provider": "value", "--channel": "value", "--folder": "value", "--json": "boolean" });
  if (parsed.error) return usage(command, json, parsed.error);
  const provider = requireProvider(command, json, parsed);
  if (typeof provider === "number") return provider;

  const folderGiven = parsed.values["--folder"];
  if (folderGiven !== undefined) {
    const folders = folderGiven.split(",").map((entry) => entry.trim()).filter(Boolean);
    if (folders.length === 0) return usage(command, json, "--folder needs at least one folder id");
    if (parsed.values["--channel"] !== undefined) return usage(command, json, "--channel and --folder cannot be used together");
    return finishChannelChange(command, json, verb, provider, { folders }, deps);
  }

  const given = parsed.values["--channel"];
  let channels = given === undefined ? [] : given.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (given !== undefined && channels.length === 0) return usage(command, json, "--channel needs at least one channel id or #name");
  if (given === undefined) {
    if (verb === "join" && provider === "slack" && !json && deps.interactive()) {
      const picked = await pickChannelsToJoin(command, json, provider, deps);
      if (typeof picked === "number") return picked;
      if (picked.length === 0) {
        console.log("No channels chosen.");
        return EXIT_SUCCESS;
      }
      channels = picked;
    } else {
      return usage(command, json, `--channel is required, with channel ids or #names separated by commas. To see which channels exist: draft connections list --provider ${provider} --available`);
    }
  }

  return finishChannelChange(command, json, verb, provider, { channels }, deps);
}

/** One line per Drive folder, so a person sees which worked and which did not. */
function printFolderResults(results: Array<Record<string, unknown>>, summary: unknown): void {
  for (const entry of results) {
    const name = String(entry.name ?? entry.id);
    if (entry.status === "failed") console.log(`${red("failed")}  ${name}: ${String(entry.message ?? entry.code ?? "did not work")}`);
    else console.log(`${entry.status === "synced" ? "synced" : "stopped"}  ${name}`);
  }
  if (typeof summary === "string") console.log(summary);
}

async function finishChannelChange(command: string, json: boolean, verb: "join" | "leave", provider: ServiceCliProvider, scope: { channels: string[] } | { folders: string[] }, deps: ChannelChangeDeps): Promise<number> {
  const result = await deps.callTool(`connections.${verb}`, { provider: toBackendProvider(provider), ...scope });
  if (!result.ok) return toolFailure(command, json, result);
  const output = record(result.output) ?? {};
  const results = Array.isArray(output.results) ? output.results.map((raw) => record(raw) ?? {}) : null;
  if (json) printJsonLine(output);
  else if (results) printFolderResults(results, output.summary);
  else console.log(typeof output.message === "string" ? output.message : verb === "join" ? "Joined." : "Left.");
  const anyFailed = (Array.isArray(output.failed) && output.failed.length > 0) || (results?.some((entry) => entry.status === "failed") ?? false);
  return anyFailed ? EXIT_OPERATIONAL_ERROR : EXIT_SUCCESS;
}

export const runConnectionsJoin = (args: string[], deps: ChannelChangeDeps = defaultChangeDeps) => runChannelChange(args, "join", deps);
export const runConnectionsLeave = (args: string[], deps: ChannelChangeDeps = defaultChangeDeps) => runChannelChange(args, "leave", deps);
