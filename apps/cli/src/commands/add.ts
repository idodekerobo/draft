// commands/add.ts — draft add <tool> [--dir <path>...] [--json]
//
// Project-local agent setup. Configures a selected repository's instruction
// file so the target coding agent discovers Draft and the CLI commands it
// may call (auth login, context list, context read). Does not install the
// Draft CLI binary, does not bootstrap a daemon, and never mutates global
// tool configuration.

import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname, isAbsolute, resolve } from "path";
import { HOSTED_CONNECTION_PROVIDERS } from "draft-core/integrations/hosted-connections";
import { DISCONNECT_PROVIDERS } from "../integrations/types.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { bold, cyan, dim, green, red } from "../utils/output.ts";

const SUPPORTED_TOOLS = ["claude-code", "codex", "cursor", "openclaw", "hermes"] as const;
type Tool = (typeof SUPPORTED_TOOLS)[number];

const INSTRUCTION_FILE: Record<Tool, string> = {
  "claude-code": "CLAUDE.md",
  codex: "AGENTS.md",
  cursor: "AGENTS.md",
  openclaw: "AGENTS.md",
  hermes: "HERMES.md",
};

const MANAGED_BLOCK_BEGIN = "<!-- draft:begin (managed by Draft — do not edit this block) -->";
const MANAGED_BLOCK_END = "<!-- draft:end -->";
const CONNECT_PROVIDER_ARGUMENT = HOSTED_CONNECTION_PROVIDERS.join("|");
const DISCONNECT_PROVIDER_ARGUMENT = DISCONNECT_PROVIDERS.filter((provider) => provider !== "claude-code").join("|");

const MANAGED_BLOCK_BODY = [
  "## Draft context",
  "",
  "This project uses Draft for its company brain and agent context.",
  "",
  "You can reach the company brain (Draft's current, synthesized context about the",
  "product, team, and priorities) through the Draft MCP tools or the `draft` CLI,",
  "whichever you have. They do the same things. Prefer the MCP tools.",
  "",
  "- The MCP tools can take a few seconds to connect. If you don't see them, search",
  "  again, or use the CLI if you have it. Don't say Draft is unavailable before you",
  "  have tried both.",
  "- If a read fails with a temporary error, retry it up to 3 times.",
  "- If a write fails, check whether it went through before you retry.",
  "- If Draft says to sign in, stop and ask the user to sign in.",
  "",
  "### Getting the latest information",
  "",
  "For anything about what is happening now, read memory first. It holds daily,",
  "weekly, and monthly summaries of what happened in the business.",
  "",
  "- `draft context read --dimension memory --period <id>` — read one memory document.",
  "  `<id>` is a day (`YYYY-MM-DD`), a week (`week-YYYY-MM-DD`, using that week's",
  "  Monday), or a month (`YYYY-MM`). Aliases like `today`, `this-week` and",
  "  `last-month` also work. For a longer span, read several periods and combine them.",
  "",
  "Use `draft context list` and `draft context read --dimension <name>` for stable",
  "background (product, team, priorities).",
  "",
  "### Commands",
  "",
  "- `draft auth login` — sign in if a command reports you're not authenticated.",
  "- `draft context list` — discover available context dimensions.",
  "- `draft context read --dimension <name>` (repeatable) or `--all` — read current context.",
  "- `draft --help` — see all available commands.",
  "",
  "### Source evidence",
  "",
  "Context is Draft's maintained business map. Sources are direct evidence across providers.",
  "Use context for orientation, then search and read sources when the map is incomplete",
  "or when a claim needs direct support.",
  "",
  "- `draft sources list [--provider <p>] [--type <t[,t...]>]` — browse ingested evidence without a query.",
  "- `draft sources search \"<query>\" [--provider <p>] [--type <t[,t...]>] [--since <UTC>] [--until <UTC>]` — search stored default representations.",
  "- `draft sources read <source_item_id> [--representation default|transcript|messages|structured]` — read selected evidence with bounded continuation.",
  "- `draft sources capture enable claude-code --dir <repo>` — install a repository-local Claude Code capture hook.",
  "",
  "A readable original transcript may not be searchable: default representations vary by",
  "provider and can be summaries, rendered source content, or mixed content. Draft returns",
  "evidence; the calling agent owns investigation, comparison, and answer generation.",
  "",
  "### Sessions",
  "",
  "- `draft sessions list [--provider <harness>] [--since <ISO>]` — list interactive conversations created in the Draft app.",
  "- `draft sessions read <id>` — read a Draft app conversation and its events.",
  "- `draft sessions start \"<task>\" [--name <n>] [--team <t>] [--repo <url> --branch <b>]` — start a named Claude cloud session for you; visible to your team. It works alone unless you give a team: sessions with the same team are told who their teammates are and what they are doing.",
  "- `draft sessions send <session> \"<text>\" [--steer] [--watch]`, `draft sessions inspect <session> [--reply-offset <n>]` (a long reply comes in pages: pass `last_reply_next_offset` as the offset to read on), `draft sessions interrupt <session> [--children]`, `draft sessions watch <session>` — message, check, stop or watch a session you started, your lead or a teammate, by id or (inside a Draft session) by name. A Draft session is told automatically when a session it started finishes a reply or stops for a person; answer a question it asked with `draft sessions answer <session> \"<answer>\"` only when the person has told you what to say (approvals and plans stay with a person).",
  "Captured coding sessions are source items with type `coding_session`; use `draft sources list` to browse them.",
  "",
  "### Rooms",
  "",
  "Rooms are Draft's own channels, group chats and direct messages. They are not Slack channels.",
  "",
  "- `draft rooms list` / `draft rooms read <room id>` — find and read a room.",
  "- `draft rooms create --channel <name>` or `--member <user id>` — make a channel or chat, only when the person asks.",
  "- `draft rooms post <room id> --text \"<message>\"` — post, only when the person asks. Your message is labeled as written by their agent.",
  "- `draft files create --room <room id> --file <path>` — upload a file, then post it with `--file-id`.",
  "",
  "### People and notifications",
  "",
  "- `draft people find [name] [--me]` — who is in the workspace.",
  "- `draft notifications list [--needs-action]` — what Draft has told the person you work for.",
  "- `draft notifications respond <id> --action answer|done|not_mine|undo [--message \"<text>\"]` — respond for them. Answer or pass on a question only with what they told you.",
  "- `draft notifications send <id or name> --text \"<message>\"` — message a teammate, only when the person asks.",
  "- `draft notifications --help` and `draft people --help` — see every option.",
  "",
  "### Hosted connections",
  "",
  "- `draft connections list` — see which of GitHub, Linear, Slack, Fireflies,",
  "  Granola, Claude Code, and Google (your own Gmail) are connected.",
  `- \`draft connections connect <${CONNECT_PROVIDER_ARGUMENT}>\` —`,
  "  connect one. These need a human at a terminal (browser handoffs, hidden",
  "  credential prompts) — don't run this on the user's behalf unless asked.",
  "  Granola also takes `--workspace-key` to connect the workspace's shared key",
  "  instead of a personal one, and requires a Granola Business/Enterprise plan.",
  `- \`draft connections disconnect <${DISCONNECT_PROVIDER_ARGUMENT}>\` —`,
  "  disconnect one (Granola also takes `--workspace-key`).",
  "",
  "### Skills",
  "",
  "Skills are reusable procedures the team saved. Use them only when the user",
  "names a skill or asks for a saved workflow or template.",
  "",
  "- `draft skills list` / `draft skills read <name>` — find and read a skill.",
  "- `draft skills add` — save a procedure when a teammate asks. Write the description",
  "  the way you'd write a skill's own SKILL.md description.",
  "- `draft skills --help` — see add/update/remove/list/read usage.",
].join("\n");

interface ParsedArgs {
  tool?: Tool;
  dirs: string[];
  json: boolean;
  error?: string;
}

function parseArgs(args: string[]): ParsedArgs {
  const dirs: string[] = [];
  let json = false;
  let tool: Tool | undefined;
  let toolSeen = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") { json = true; continue; }
    if (arg === "--dir") {
      const value = args[++i];
      if (value === undefined) return { dirs, json, error: "--dir requires a value" };
      dirs.push(value);
      continue;
    }
    if (arg.startsWith("--dir=")) { dirs.push(arg.slice("--dir=".length)); continue; }
    if (arg.startsWith("--")) return { dirs, json, error: `unknown flag: ${arg}` };
    if (toolSeen) return { dirs, json, error: `unexpected argument: ${arg}` };
    toolSeen = true;
    if (!(SUPPORTED_TOOLS as readonly string[]).includes(arg)) {
      return { dirs, json, error: `unknown tool: ${arg} (expected one of ${SUPPORTED_TOOLS.join(", ")})` };
    }
    tool = arg as Tool;
  }

  if (!tool) return { dirs, json, error: `missing tool — expected one of ${SUPPORTED_TOOLS.join(", ")}` };
  return { tool, dirs, json };
}

async function promptForDirs(): Promise<string[]> {
  const cwd = process.cwd();
  process.stdout.write(`Project directory ${dim(`[${cwd}]`)}: `);
  const first = (await readLine()).trim();
  return [first || cwd];
}

function readLine(): Promise<string> {
  return new Promise((resolve) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdin.on("data", (chunk: string) => {
      input += chunk;
      if (input.includes("\n")) {
        process.stdin.pause();
        resolve(input.split("\n")[0]);
      }
    });
  });
}

interface DirResult {
  dir: string;
  ok: true;
  filePath: string;
  wrote: boolean;
}

interface DirError {
  dir: string;
  ok: false;
  code: string;
  message: string;
}

function validateAndWrite(rawDir: string, tool: Tool): DirResult | DirError {
  const dir = isAbsolute(rawDir) ? rawDir : resolve(process.cwd(), rawDir);

  if (!existsSync(dir)) {
    return { dir: rawDir, ok: false, code: "directory_not_found", message: `directory not found: ${dir}` };
  }
  if (!statSync(dir).isDirectory()) {
    return { dir: rawDir, ok: false, code: "not_a_directory", message: `not a directory: ${dir}` };
  }

  const fileName = INSTRUCTION_FILE[tool];
  const filePath = resolve(dir, fileName);

  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      return { dir: rawDir, ok: false, code: "symlink_target", message: `refusing to write through a symlink: ${filePath}` };
    }
  } catch {
    // file doesn't exist yet — fine
  }

  const wrote = writeManagedBlock(filePath);
  return { dir: rawDir, ok: true, filePath, wrote };
}

/**
 * Returns true if the file's bytes changed, false if the managed block was
 * already current (no write performed) — needed for idempotent no-op reruns.
 */
function writeManagedBlock(filePath: string): boolean {
  const block = `${MANAGED_BLOCK_BEGIN}\n${MANAGED_BLOCK_BODY}\n${MANAGED_BLOCK_END}`;
  const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";

  const beginIdx = existing.indexOf(MANAGED_BLOCK_BEGIN);
  let next: string;
  if (beginIdx !== -1) {
    const endIdx = existing.indexOf(MANAGED_BLOCK_END, beginIdx);
    if (endIdx !== -1) {
      const before = existing.slice(0, beginIdx);
      const after = existing.slice(endIdx + MANAGED_BLOCK_END.length).replace(/^\n/, "");
      next = before + block + (after ? "\n" + after : "\n");
    } else {
      next = existing.slice(0, beginIdx) + block + "\n";
    }
  } else {
    const sep = existing.length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    next = existing + sep + block + "\n";
  }

  if (next === existing) return false;

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, next);
  return true;
}

export async function runAdd(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.error) {
    if (parsed.json) printJsonLine(errorPayload("invalid_usage", parsed.error));
    else {
      console.error(red(`draft add: ${parsed.error}`));
      console.error(`Usage: draft add <${SUPPORTED_TOOLS.join("|")}> [--dir <path>...] [--json]`);
    }
    return EXIT_USAGE_ERROR;
  }
  const { tool, json } = parsed;
  let dirs = parsed.dirs;

  if (dirs.length === 0) {
    if (!process.stdin.isTTY) {
      const message = "no --dir given and stdin is not a TTY — pass one or more --dir <path>";
      if (json) printJsonLine(errorPayload("invalid_usage", message));
      else console.error(red(`draft add: ${message}`));
      return EXIT_USAGE_ERROR;
    }
    dirs = await promptForDirs();
  }

  const results = dirs.map((d) => validateAndWrite(d, tool!));
  const failures = results.filter((r): r is DirError => !r.ok);
  const successes = results.filter((r): r is DirResult => r.ok);

  if (json) {
    printJsonLine({
      status: failures.length === 0 ? "ok" : "partial_error",
      tool,
      results: results.map((r) =>
        r.ok
          ? { dir: r.dir, ok: true, file: r.filePath, changed: r.wrote }
          : { dir: r.dir, ok: false, code: r.code, message: r.message }
      ),
    });
  } else {
    for (const r of successes) {
      console.log(`  ${green("✓")} ${r.filePath} ${dim(r.wrote ? "(updated)" : "(already current)")}`);
    }
    for (const r of failures) {
      console.error(`  ${red("✗")} ${r.dir}: ${r.message}`);
    }
    if (successes.length > 0) {
      console.log("");
      console.log(`${bold(`Draft configured for ${tool}`)}.`);
      console.log(`Run ${cyan("draft auth login")} to sign in, then ${cyan("draft context list")} to see available context.`);
    }
  }

  return failures.length === 0 ? EXIT_SUCCESS : EXIT_OPERATIONAL_ERROR;
}
