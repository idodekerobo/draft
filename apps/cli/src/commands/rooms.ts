// commands/rooms.ts — draft rooms list | read | post, and draft files create
//
// Draft's own channels, group chats and direct messages. Each command is one Draft tool, called as the signed-in
// person. `files create` also uploads the file, because the tool only returns the link to send it to.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { callPersonTool, runModeErrorMessage } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, dim, red } from "../utils/output.ts";

const ROOMS_USAGE = `Usage:
  draft rooms list [--json]
  draft rooms read <room id> [--thread <message id>] [--before <seq>] [--limit <n>] [--json]
  draft rooms post <room id> [--text <markdown>] [--thread <message id>] [--file-id <id>]... [--message-id <id>] [--json]

A room is a channel, a group chat or a direct message in Draft. These are not Slack channels.
A message you post is shown as written by your agent. Pass --message-id again to retry without posting twice.`;
const FILES_USAGE = `Usage:
  draft files create --room <room id> --file <path> [--metadata-file <json>] [--cover <jpg>] [--json]

Uploads a file for a room and prints its id. Then run: draft rooms post <room id> --file-id <id>
A short needs --metadata-file with type "short", title, summary, script, durationSeconds and sources, and --cover.`;

interface Parsed {
  positionals: string[];
  values: Record<string, string[]>;
  json: boolean;
  help: boolean;
  error?: string;
}

function parse(args: string[], names: readonly string[], repeatable: readonly string[] = []): Parsed {
  const parsed: Parsed = { positionals: [], values: {}, json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") { parsed.json = true; continue; }
    if (arg === "--help" || arg === "-h") { parsed.help = true; continue; }
    if (!arg.startsWith("--")) { parsed.positionals.push(arg); continue; }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (!names.includes(name)) { parsed.error ??= `unknown flag: --${name}`; continue; }
    const value = inline ?? args[++i];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) { parsed.error ??= `--${name} requires a value`; continue; }
    if (parsed.values[name] && !repeatable.includes(name)) { parsed.error ??= `--${name} was given twice`; continue; }
    (parsed.values[name] ??= []).push(value);
  }
  return parsed;
}

function fail(command: string, json: boolean, code: string, message: string, exitCode = EXIT_OPERATIONAL_ERROR, action?: string): number {
  if (json) printJsonLine(errorPayload(code, message, action));
  else console.error(red(`${command}: ${message}${action ? ` Run \`${action}\`.` : ""}`));
  return exitCode;
}

async function call<T>(command: string, json: boolean, tool: string, input: Record<string, unknown>): Promise<{ output: T } | number> {
  const result = await callPersonTool(tool, input);
  if (result.ok) return { output: result.output as T };
  if (result.toolStatus) return fail(command, json, result.refusal ?? result.code, result.message ?? "The request did not work.");
  if (result.code === "not_authenticated") return fail(command, json, result.code, "Not signed in.", EXIT_OPERATIONAL_ERROR, "draft auth login");
  return fail(command, json, result.code, runModeErrorMessage(result.code) ?? "Could not reach Draft right now. Retry shortly.");
}

const wholeNumber = (value: string | undefined) => (value === undefined ? undefined : /^[1-9]\d*$/.test(value) ? Number(value) : null);

interface RoomRow { id: string; kind: string; name: string; unread: number }
interface MessageRow {
  id: string; seq: number; body: string; createdAt: string; replyCount?: number;
  author: { kind: string; name?: string; actedFor?: string };
  files: Array<{ id: string; name: string }>;
}

async function list(args: string[]): Promise<number> {
  const command = "draft rooms list";
  const flags = parse(args, []);
  if (flags.error || flags.positionals.length) return fail(command, flags.json, "invalid_usage", flags.error ?? `unexpected argument: ${flags.positionals[0]}`, EXIT_USAGE_ERROR);
  const result = await call<{ rooms: RoomRow[] }>(command, flags.json, "rooms.list", {});
  if (typeof result === "number") return result;
  if (flags.json) printJsonLine(result.output);
  else if (result.output.rooms.length === 0) console.log("No rooms yet. Create one in the Draft app.");
  else for (const room of result.output.rooms) console.log(`${bold(room.kind === "channel" ? `# ${room.name}` : room.name)}${room.unread ? ` (${room.unread} unread)` : ""}  ${dim(`${room.kind} ${room.id}`)}`);
  return EXIT_SUCCESS;
}

async function read(args: string[]): Promise<number> {
  const command = "draft rooms read";
  const flags = parse(args, ["thread", "before", "limit"]);
  const [roomId, extra] = flags.positionals;
  const before = wholeNumber(flags.values.before?.[0]);
  const limit = wholeNumber(flags.values.limit?.[0]);
  const problem = flags.error ?? (!roomId || extra ? "give one room id, from draft rooms list" : before === null || limit === null ? "--before and --limit take a whole number" : undefined);
  if (problem) return fail(command, flags.json, "invalid_usage", problem, EXIT_USAGE_ERROR);
  const thread = flags.values.thread?.[0];
  const result = await call<{ messages: MessageRow[] }>(command, flags.json, "rooms.read", { roomId, ...(thread ? { threadRootId: thread } : {}), ...(before ? { before } : {}), ...(limit ? { limit } : {}) });
  if (typeof result === "number") return result;
  if (flags.json) { printJsonLine(result.output); return EXIT_SUCCESS; }
  if (result.output.messages.length === 0) console.log("No messages.");
  for (const message of result.output.messages) {
    const author = message.author.name ?? (message.author.actedFor ? `Agent, for ${message.author.actedFor}` : "Draft");
    console.log(`${bold(author)} ${dim(`${message.createdAt}  ${message.id}  seq ${message.seq}`)}`);
    if (message.body) console.log(message.body);
    for (const file of message.files) console.log(dim(`[file] ${file.name}`));
    if (message.replyCount) console.log(dim(`${message.replyCount} ${message.replyCount === 1 ? "reply" : "replies"}`));
    console.log("");
  }
  return EXIT_SUCCESS;
}

async function post(args: string[]): Promise<number> {
  const command = "draft rooms post";
  const flags = parse(args, ["text", "thread", "file-id", "message-id"], ["file-id"]);
  const [roomId, extra] = flags.positionals;
  const text = flags.values.text?.[0];
  const fileIds = flags.values["file-id"];
  const problem = flags.error ?? (!roomId || extra ? "give one room id, then the message with --text" : !text && !fileIds ? "give --text, --file-id, or both" : undefined);
  if (problem) return fail(command, flags.json, "invalid_usage", problem, EXIT_USAGE_ERROR);
  const result = await call<{ messageId: string }>(command, flags.json, "rooms.post", {
    roomId, ...(text ? { text } : {}), ...(fileIds ? { fileIds } : {}),
    ...(flags.values.thread ? { threadRootId: flags.values.thread[0] } : {}), ...(flags.values["message-id"] ? { messageId: flags.values["message-id"][0] } : {}),
  });
  if (typeof result === "number") return result;
  if (flags.json) printJsonLine(result.output);
  else console.log(`Posted. ${dim(result.output.messageId)}`);
  return EXIT_SUCCESS;
}

async function createFile(args: string[]): Promise<number> {
  const command = "draft files create";
  const flags = parse(args, ["room", "file", "metadata-file", "cover"]);
  const room = flags.values.room?.[0];
  const path = flags.values.file?.[0];
  if (flags.error || flags.positionals.length || !room || !path) return fail(command, flags.json, "invalid_usage", flags.error ?? "usage: draft files create --room <room id> --file <path>", EXIT_USAGE_ERROR);
  let bytes: Buffer;
  let cover: Buffer | undefined;
  let metadata: unknown;
  try {
    bytes = readFileSync(path);
    if (flags.values.cover) cover = readFileSync(flags.values.cover[0]!);
    if (flags.values["metadata-file"]) metadata = JSON.parse(readFileSync(flags.values["metadata-file"][0]!, "utf8"));
  } catch (error) {
    return fail(command, flags.json, "invalid_usage", error instanceof SyntaxError ? "--metadata-file is not valid JSON" : `could not read a file: ${(error as Error).message}`, EXIT_USAGE_ERROR);
  }
  const result = await call<{ fileId: string; uploadUrl: string; coverUploadUrl?: string }>(command, flags.json, "files.create", { roomId: room, name: basename(path), sizeBytes: bytes.length, ...(metadata ? { metadata } : {}) });
  if (typeof result === "number") return result;
  const { fileId, uploadUrl, coverUploadUrl } = result.output;
  if (coverUploadUrl && !cover) return fail(command, flags.json, "invalid_usage", "a short needs its cover image: pass --cover <jpg>", EXIT_USAGE_ERROR);
  const put = async (url: string, body: Buffer) => {
    const stored = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(body) }).catch(() => null);
    return stored?.ok === true;
  };
  const sent = await Promise.all([put(uploadUrl, bytes), ...(coverUploadUrl ? [put(coverUploadUrl, cover!)] : [])]);
  if (sent.includes(false)) return fail(command, flags.json, "upload_failed", "The upload did not finish. Run the command again.");
  if (flags.json) printJsonLine({ fileId });
  else console.log(`Uploaded. Post it with: draft rooms post ${room} --file-id ${fileId}`);
  return EXIT_SUCCESS;
}

export async function runRooms(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  if (!verb || verb === "--help" || verb === "-h" || rest.includes("--help")) { console.log(ROOMS_USAGE); return EXIT_SUCCESS; }
  if (verb === "list") return list(rest);
  if (verb === "read") return read(rest);
  if (verb === "post") return post(rest);
  return fail("draft rooms", rest.includes("--json"), "invalid_usage", `unknown command: ${verb}. Use list, read or post.`, EXIT_USAGE_ERROR);
}

export async function runFiles(args: string[]): Promise<number> {
  const [verb, ...rest] = args;
  if (!verb || verb === "--help" || verb === "-h" || rest.includes("--help")) { console.log(FILES_USAGE); return EXIT_SUCCESS; }
  if (verb === "create") return createFile(rest);
  return fail("draft files", rest.includes("--json"), "invalid_usage", `unknown command: ${verb}. Use create.`, EXIT_USAGE_ERROR);
}
