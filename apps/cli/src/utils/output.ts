// utils/output.ts — ANSI color helpers and status rendering

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";

export const bold = (s: string) => `${BOLD}${s}${RESET}`;
export const dim = (s: string) => `${DIM}${s}${RESET}`;
export const red = (s: string) => `${RED}${s}${RESET}`;
export const green = (s: string) => `${GREEN}${s}${RESET}`;
export const yellow = (s: string) => `${YELLOW}${s}${RESET}`;
export const cyan = (s: string) => `${CYAN}${s}${RESET}`;

export function printHelp(): void {
  console.log(`${bold("Draft")} — hosted control plane client for Claude Code, Codex, and Cursor`);
  console.log("");
  console.log(`Usage: ${cyan("draft")} <command> [args]`);
  console.log("");
  console.log("Commands:");
  const cmds: [string, string][] = [
    ["add <tool> [--dir <path>...]", "Configure a project's instruction file for an agent tool"],
    ["auth login",                 "Sign in via device pairing"],
    ["auth logout",                "Sign out and clear local credentials"],
    ["auth whoami",                "Show the current signed-in identity"],
    ["onboarding start|status|resume|cancel", "Set up Draft from the terminal and resume in the browser"],
    ["context list",               "List available context dimensions"],
    ["context read --dimension <name>", "Print one or more context dimensions"],
    ["context read --all",         "Print every context dimension"],
    ["context read --dimension memory --period <today|this-week|...>", "Print one memory period (day/week/month)"],
    ["context read --paths <a.md,b.md> [--history <n>] [--version <id>]", "Print exact documents, and the last n versions that changed each"],
    ["context export [--out <dir>|--zip <file>]", "Export the full context as markdown files (--force to overwrite)"],
    ["context history <path> | --search <text> | --entry <id>", "Why a document changed: who, why, and the text removed and added"],
    ["context edit <path> --old <text> --new <text> --summary <why>", "Correct part of one document (--reason says why; --edits-file for several edits)"],
    ["people find [name] [--me]",  "Find the people in the workspace"],
    ["people create <name>",       "Add a teammate (an admin approves them)"],
    ["people update <id|name> --provider <p> --external-id <id>", "Record another way to recognise a person"],
    ["people pending",             "List people waiting for approval"],
    ["people approve <id|name>",   "Approve a pending person (admins)"],
    ["people reject <id|name>",    "Reject a pending person (admins)"],
    ["routines list|options|create|update|delete|run|runs", "Routines: work Draft runs once, on a schedule, or when something happens"],
    ["activity list",              "What the workspace's agents have run, newest first"],
    ["workspace invite-link",      "Get a reusable invite link for an approved teammate"],
    ["cloud env show",             "What your team's sandboxes get: packages, setup script, hosts, secret names"],
    ["cloud env update",           "Change the packages, setup script or allowed hosts"],
    ["cloud secrets set <NAME>",   "Add or replace a secret (hidden prompt)"],
    ["cloud secrets unset <NAME>", "Remove a secret"],
    ["home needs-you",             "What needs you now: approvals, questions, to-dos, failed sends"],
    ["notifications list", "Your notifications, newest first"],
    ["notifications respond <id> --action <a> [--message <text>]", "Answer, mark done, pass on or undo a notification"],
    ["notifications send <id|name> --text <message>", "Message a teammate, route a to-do or ask a question"],
    ["notifications status <id>", "Check whether a notification was delivered"],
    ["rooms list|read <room>",    "Draft's own channels, group chats and direct messages"],
    ["rooms post <room> --text <message>", "Post in a room, or in a thread with --thread"],
    ["rooms post <room> --react-to <id> --emoji <e>", "React to a message; --remove takes it back"],
    ["rooms create --channel <name> | --member <id>", "Create a channel, DM or group chat"],
    ["webhooks list|create|revoke",    "Let an outside server post into a channel"],
    ["files create --room <room> --file <path>", "Upload a file or a short to post in a room"],
    ["sources list",              "Browse ingested source evidence"],
    ["sources search \"<query>\"", "Search cross-provider source evidence"],
    ["sources capture enable claude-code", "Capture this repo's Claude Code sessions"],
    ["sources read <source_item_id>", "Read a source or an available original representation"],
    ["sessions list",              "List Draft app conversations"],
    ["sessions read <id>",         "Read a Draft app session and its events"],
    ["sessions start \"<task>\" [--name <n>]",  "Start a named Claude cloud session for you (visible to your team)"],
    ["sessions send|inspect|interrupt|watch|answer <session>", "Message, check, stop, watch or answer a session you started or a teammate"],
    ["connections list [--provider slack --available]", "Show each connection, and with --available every Slack channel"],
    ["connections connect --provider <provider>", "Connect google (for drive and gmail), github, slack, linear, fireflies, granola, or claude-code"],
    ["connections disconnect --provider <provider>", "Disconnect GitHub, Slack, Linear, Fireflies, or Granola"],
    ["connections read --provider <provider> [--channel <channel>]", "Read from a provider: Slack, Gmail, Drive, or one meeting"],
    ["connections search --provider <provider> [--query <text>]", "Search a provider, or list recent Fireflies and Granola meetings"],
    ["connections join --provider <provider> [--channel <list>]", "Have the bot join channels (slack)"],
    ["connections leave --provider <provider> --channel <list>", "Have the bot leave channels (slack)"],
    ["connections post --provider <provider> --channel <channel> --text <text>", "Post a message (slack), or comment on a file (drive: --file-id)"],
    ["connections edit --provider google-drive --file-id <id> [--old-text <t> --new-text <t>]", "Change a Doc or Sheet in a synced Drive folder"],
    ["connections create --provider google-drive --type <doc|sheet> --title <t> --folder-id <id>", "Create a Doc or Sheet in a synced Drive folder"],
    ["connections create --provider google-calendar --type event --title <t> --start <time> --end <time>", "Create a Calendar event"],
    ["connections edit --provider google-calendar --event-id <id> [--response accepted]", "Change a Calendar event, or answer an invitation"],
    ["connections delete --provider google-calendar --event-id <id>", "Delete a Calendar event"],
    ["skills list",                "List the company's skill marketplace"],
    ["skills read <name>",         "Print one skill's full description and content"],
    ["skills add [<name>] --description \"<text>\"", "Save a new company skill (see skills --help)"],
    ["skills update <name>",       "Replace a skill's content/description"],
    ["skills remove <name>",       "Soft-delete a skill"],
    ["update",                     "Update the draft CLI to the latest release"],
    ["update --check",             "Check for an update without installing it"],
    ["uninstall",                  "Remove the draft CLI (keeps ~/.draft data)"],
    ["completion",                 "Generate shell tab completion script"],
  ];
  for (const [cmd, desc] of cmds) {
    console.log(`  ${cyan(cmd.padEnd(36))}${desc}`);
  }
  console.log("");
  console.log(`Getting started: run ${cyan("draft auth login")} to sign in,`);
  console.log(`then ${cyan("draft context list")} for the maintained map, or ${cyan("draft sources search \"<query>\"")} for evidence.`);
  console.log("");
  console.log(`Run ${cyan("draft <command> --json")} for machine-readable output.`);
  console.log(`Run ${cyan("draft --version")} to print the installed CLI version.`);
  console.log(`Exit codes: 0=success  1=auth/API error  2=invalid usage  130=interrupted`);
}
