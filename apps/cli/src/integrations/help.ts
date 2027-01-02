// integrations/help.ts — usage text for `draft connections`. Each subcommand has its own page so agents read only what they need.
// `list --provider slack --help` is the page for every way to browse Slack's channels.

import { HOSTED_CONNECTION_PROVIDERS } from "draft-core/integrations/hosted-connections";
import { providerHelp } from "./provider-help.ts";
import { DISCONNECT_PROVIDERS } from "./types.ts";

const PROVIDERS = HOSTED_CONNECTION_PROVIDERS.join(", ");
const DISCONNECTABLE_PROVIDERS = DISCONNECT_PROVIDERS.filter((provider) => provider !== "claude-code").join(", ");

export function integrationsGroupHelp(): string {
  return `Usage: draft connections <command> [options]

Commands:
  list                                   Show each connection: status, what it brings in, what you can do with it
  connect --provider <provider>          Connect a provider (prints a link with --json or without a terminal)
  disconnect --provider <provider>       Disconnect a provider (--yes to confirm)
  join --provider <provider> ...         Have the bot join channels, or choose the folders Draft syncs
  leave --provider <provider> ...        Have the bot leave channels, or stop syncing folders
  read --provider <provider> ...         Read from a connected provider: Slack channel messages, a Gmail message, a Calendar event, a Drive file
  search --provider <provider> ...       Search a connected provider (see list for which can)
  post --provider <provider> ...         Post a message (slack), or comment on a Drive file
  create --provider <provider> ...       Create a Drive Doc or Sheet, or a Calendar event
  edit --provider <provider> ...         Change a Drive Doc or Sheet, or a Calendar event (or answer an invitation)
  delete --provider google-calendar ...  Delete a Calendar event

Every command takes the provider as a flag, never as a bare word.
Run \`draft connections <command> --help\` for details.
For every way to see Slack's channels, run \`draft connections list --provider slack --help\`.
`;
}

function slackListHelp(): string {
  return `Usage: draft connections list --provider slack [--available [--query <text>] [--limit <n>] [--cursor <cursor>]] [--json]

Slack: whether it is connected, which channels the bot is in, and every public channel you could add.

What each form shows:
  draft connections list --provider slack
      Slack's status and the channels the bot has joined, with their ids.
  draft connections list --provider slack --available
      Also every public channel, biggest first: name, id, member count, and whether the bot is in it
      ("in" or "not in"). The channels the bot is already in are listed too. 50 per page.
  draft connections list --provider slack --available --query eng
      Only channels whose name contains "eng". Case and a leading # do not matter.
  draft connections list --provider slack --available --limit 100
      How many channels per page, 1 to 100.
  draft connections list --provider slack --available --cursor '<cursor>'
      The next page. A page that has more ends with a "More:" line holding the exact command to run.
      The last page has none.
  draft connections list --provider slack --json
  draft connections list --provider slack --available --json
      The same, as JSON: "channels" is the joined list, and with --available, "available.channels" is
      the page and "available.nextCursor" is the cursor for the next page (null on the last).

Flags:
  --provider slack   Required for --available (people only; a routine sees the channels it may use)
  --available        Also list every public channel, whether or not the bot is in it
  --query <text>     With --available: only channels whose name contains this
  --limit <n>        With --available: channels per page, 1 to 100 (default 50)
  --cursor <cursor>  With --available: the cursor of the previous page
  --json             Print the tool's output as JSON

Then, with an id or #name from the list:
  draft connections join --provider slack --channel '#eng'            Add channels (comma separated)
  draft connections leave --provider slack --channel '#eng'           Remove channels
  draft connections read --provider slack --channel '#eng'            Read recent messages
  draft connections post --provider slack --channel '#eng' --text '…' Post a message
`;
}

const SEARCH_HELP = `Usage: draft connections search --provider <provider> [--query <text>] [--content <notes|transcript|title>] [--since <date>] [--until <date>] [--limit <n>] [--cursor <cursor>] [--json]

Searches a connected provider live and prints one line per result: date, title, a snippet and its id.
Providers that support it are listed under "you can" by \`draft connections list\`. Read a result with
\`draft connections read\` and its id. A page that has more ends with a "More:" line holding the exact
command for the next page.

Slack has no live search. Messages Draft stored are searched with \`draft sources search --provider slack\`.

Flags:
  --provider <provider>  The provider to search (required)
  --query <text>         What to look for. Required for Gmail and Google Drive. Omit it for recent Fireflies or Granola meetings, or to list Google Calendar events
  --content <kind>       Fireflies and Granola, with --query: notes, transcript, or title. Omit it for recent meetings
  --since <date>         Only items on or after this ISO date. Google Calendar: an ISO time with an offset or Z, or a date (that day in UTC); default now
  --until <date>         Only items before this ISO date. Google Calendar: the end of the window
  --limit <n>            How many results, 1 to 50 (default 20). Granola allows at most 30
  --cursor <cursor>      The cursor of the previous page
  --file-id <id>         Google Drive: only inside this file
  --calendar-id <id>     Google Calendar: only this calendar (default: all your selected calendars)
  --include-history      Google Drive: also search older versions
  --json                 Print the tool's output as JSON

Examples:
  draft connections search --provider <provider> --query 'quarterly plan' --since 2026-10-01 --limit 10
  draft connections search --provider fireflies --limit 10
  draft connections search --provider granola --query 'roadmap' --content notes
`;

export function integrationsSubcommandHelp(subcommand: string, provider?: string): string | null {
  const base = baseSubcommandHelp(subcommand, provider);
  const extra = providerHelp(provider, subcommand);
  return base !== null && extra ? `${base}\n${extra}` : base;
}

function baseSubcommandHelp(subcommand: string, provider?: string): string | null {
  switch (subcommand) {
    case "search":
      return SEARCH_HELP;
    case "list":
      if (provider === "slack") return slackListHelp();
      return `Usage: draft connections list [--provider <provider>] [--available [--query <text>] [--limit <n>] [--cursor <cursor>]] [--json]

Shows every provider: whether it is connected and whether you connected it,
what it brings in, the routine triggers and abilities it unlocks, what you can
do with it, and the command that connects it. With --provider github it also
lists the connected repositories. For Slack it also lists the
channels the bot has joined. Start here to learn what to pass to join, read and post.

Providers: ${PROVIDERS}

Flags:
  --provider <provider>  Only this provider
  --available            With --provider slack: also list every public channel and whether the bot is in it
  --query <text>         With --available: only channels whose name contains this
  --limit <n>            With --available: channels per page, 1 to 100 (default 50)
  --cursor <cursor>      With --available: the cursor of the previous page
  --json                 Print the tool's output unchanged, as JSON

Examples:
  draft connections list
  draft connections list --provider slack
  draft connections list --provider slack --available --query eng
  draft connections list --json

For every way to see Slack's channels: draft connections list --provider slack --help
`;
    case "connect":
      return `Usage: draft connections connect --provider <provider> [--json] [--wait]

Providers: ${PROVIDERS}

With --json or without a terminal it prints a link for the person to open;
the key never passes through the CLI. Add --wait to wait until connected.
If the provider is already connected it says so and prints no link.

In a terminal, without --json, it runs the interactive flow (a prompt for the
key, or a browser handoff). For Slack, that flow also asks which channels to join.
To change channels later, use join and leave.

Flags:
  --provider <provider>  The provider to connect (required)
  --json                 Print the link as one JSON line: {"status":"action_required",...}
  --wait                 After the link, check every 3 seconds until connected or the link expires
  --credential-stdin     Read the key from stdin (linear, claude-code, slack, granola)
  --credential-fd <n>    Read the key from file descriptor n (linear, claude-code, slack, granola)
  --no-open              Do not open a browser (github, slack, fireflies; terminal flow only)
  --workspace-key        Connect the workspace's shared Granola key (granola; terminal flow only)

Examples:
  draft connections connect --provider linear
  draft connections connect --provider linear --json --wait
  draft connections connect --provider granola --workspace-key
`;
    case "disconnect":
      return `Usage: draft connections disconnect --provider <provider> [--yes] [--json] [--workspace-key]

Providers: ${DISCONNECTABLE_PROVIDERS}

Without --yes it reports what would stop and changes nothing. Run it again
with --yes to disconnect. Only the person who connected a provider can
disconnect it.

Flags:
  --provider <provider>  The provider to disconnect (required)
  --yes                  Confirm and disconnect
  --json                 Print the result as JSON
  --workspace-key        Disconnect the workspace's shared Granola key (granola only)

Examples:
  draft connections disconnect --provider linear
  draft connections disconnect --provider linear --yes
  draft connections disconnect --provider granola --workspace-key --yes
`;
    case "join":
      return `Usage: draft connections join --provider <provider> [--channel <channel>[,<channel>...]] [--json]

Have a connected provider join channels. Providers that support it: slack (its bot joins public channels,
so Draft reads them and a routine can post in them). It changes only the channels you name and says which
it joined, which it was already in, and which failed.

--channel takes channel ids or #names, separated by commas. To see which channels exist and which the bot
is already in: draft connections list --provider slack --available

Without --channel, in a terminal and without --json, it shows the 100 biggest channels the bot is not in
and asks which to join. A script or an agent has no terminal, so it must pass --channel.

Flags:
  --provider <provider>  The provider (required)
  --channel <list>       Channels to join, ids or #names, comma separated
  --folder <list>        Google Drive: folder ids to sync, comma separated (not with --channel)
  --json                 Print the result as JSON

Examples:
  draft connections join --provider slack --channel '#eng'
  draft connections join --provider slack --channel '#eng,#ops,C0123ABC'
  draft connections join --provider slack
`;
    case "leave":
      return `Usage: draft connections leave --provider <provider> --channel <channel>[,<channel>...] [--json]

Have a connected provider leave channels. Providers that support it: slack (its bot leaves public channels
and Draft stops reading them; messages already read stay). It changes only the channels you name and says
which it left and which it was not in.

--channel takes channel ids or #names, separated by commas. To see the channels the bot is in:
draft connections list --provider slack

Flags:
  --provider <provider>  The provider (required)
  --channel <list>       Channels to leave, ids or #names, comma separated
  --folder <list>        Google Drive: folder ids to stop syncing, comma separated (not with --channel)
  --json                 Print the result as JSON

Examples:
  draft connections leave --provider slack --channel '#eng'
  draft connections leave --provider slack --channel '#eng,#ops'
`;
    case "read":
      return `Usage: draft connections read --provider <provider> [--channel <channel> [--limit <n>]] [--message-id <id> | --thread-id <id>] [--file-id <id>] [--meeting-id <id> [--content <notes|transcript>]] [--json]

Reads from a connected provider. Each provider takes its own flags, and refuses a call that lacks them.
\`draft connections list\` shows what each provider takes.

Slack: --channel is a channel id or #name the bot has joined (\`draft connections list --provider slack\`
shows them). Read before you post, and do not repeat a message already sent.
Gmail: --message-id or --thread-id, from \`draft connections search\`. Add --attachment-id to download one attachment.
Google Drive: --file-id, from \`draft connections search\`. Add --version or --as-of to pick a version.
Google Calendar: --event-id, from \`draft connections search\`, with the --calendar-id it shows.
Fireflies and Granola: --meeting-id, from \`draft connections search\`. --content is notes (default) or transcript. Granola transcripts also take --from-time.

Flags:
  --provider <provider>  The provider to read from (required)
  --channel <channel>    Slack: the channel to read (required for Slack)
  --limit <n>            Slack: how many recent messages, 1 to 50 (default 20)
  --message-id <id>      Gmail: one message
  --thread-id <id>       Gmail: a whole thread
  --attachment-id <id>   Gmail, with --message-id: one attachment
  --file-id <id>         Google Drive: a file
  --event-id <id>        Google Calendar: one event
  --calendar-id <id>     Google Calendar: the calendar the event is on (default: primary)
  --range <cells>        Google Drive Sheet, with --file-id: read these cells live, in the shape --expected takes
  --version <id>         Google Drive: a version of the file
  --as-of <time>         Google Drive: the version current at this ISO time
  --include <list>       Google Drive: versions (list stored versions), diff (with --version: what it changed), or both
  --max-bytes <n>        Gmail and Google Drive: how many bytes to return at a time
  --meeting-id <id>      Fireflies and Granola: one meeting
  --content <kind>       Fireflies and Granola: notes (default) or transcript
  --from-time <time>     Granola transcript: a passage startTime from search
  --cursor <cursor>      The cursor of the previous page. A page that has more ends with a "More:" line
  --json                 Print the tool's output as JSON

Examples:
  draft connections read --provider slack --channel '#general'
  draft connections read --provider slack --channel C0123ABC --limit 5 --json
  draft connections read --provider google-drive --file-id <id> --version <id> --include diff
`;
    case "post":
      return `Usage: draft connections post --provider <provider> (--channel <channel> | --file-id <id> [--comment-id <id>]) --text <text> [--json]

Slack: posts a message in a channel the bot has joined. Draft adds a line saying who sent it.
Google Drive: comments on a file in a synced folder, or replies to a comment. --comment-id comes from
\`draft connections read\`, which shows each comment's id. Writes use your own Google login.

Flags:
  --provider <provider>  The provider to post through (required)
  --channel <channel>    Slack: the channel to post in
  --file-id <id>         Google Drive: the file to comment on
  --comment-id <id>      Google Drive: reply to this comment
  --text <text>          The message (required; - reads stdin)
  --json                 Print the tool's output as JSON

Examples:
  draft connections post --provider slack --channel '#standup' --text 'Deploy is done.'
  echo 'Deploy is done.' | draft connections post --provider slack --channel '#standup' --text -
  draft connections post --provider google-drive --file-id <id> --text 'Please review section 2.'
`;
    case "edit":
      return `Usage: draft connections edit --provider google-drive --file-id <id> (--old-text <text> --new-text <markdown> | --append-text <markdown> | --range <cells> --values <json> --expected <json> | --range <tab> --values <json> --append) [--suggest] [--json]

Changes a Doc or a Sheet in a synced Drive folder, with your own Google login. Read the file first.

Doc: --old-text is copied exactly from \`draft connections read\`, from one paragraph, and must match once.
--new-text is markdown: headings, bullets, bold, italic and links become real formatting. Plain text
inside a heading keeps the heading. --append-text adds paragraphs at the end. --suggest leaves the change
as a suggestion for a person to accept; use it only when asked. A flag may be - to read stdin (one only).
Sheet: read the cells first with \`draft connections read --provider google-drive --file-id <id> --range <cells>\`.
--values is JSON rows exactly the size of --range. --expected is the cells you read, so the write is
refused if they changed. Cells are written as typed, never as formulas. --append adds rows instead.

Flags:
  --provider <provider>  google-drive (required)
  --file-id <id>         The file (required)
  --old-text <text>      Doc: the text to replace
  --new-text <markdown>  Doc: what replaces it
  --append-text <md>     Doc: markdown to add at the end
  --suggest              Doc: leave a suggestion instead of changing the text
  --range <cells>        Sheet: such as 'Tracker'!B2:D4
  --values <json>        Sheet: the new cells
  --expected <json>      Sheet: the current cells of --range
  --append               Sheet: add --values as new rows
  --json                 Print the tool's output as JSON

The result prints a command that shows exactly what changed.

Examples:
  draft connections edit --provider google-drive --file-id <id> --old-text '## Goals' --new-text '## Goals for Q1'
  draft connections edit --provider google-drive --file-id <id> --range 'Tracker'!A2:B2 --values '[["Q4","Ana"]]' --expected '[["Q3","Bo"]]'
`;
    case "create":
      return `Usage: draft connections create --provider google-drive --type <doc|sheet> --title <title> --folder-id <id> [--content <markdown> | --values <json>] [--json]

Creates a Google Doc from markdown, or a Sheet from rows, inside a synced Drive folder. It uses your own
Google login. Headings, lists, bold, italic and links in the markdown become real formatting. Images are dropped.
The output includes the file id, its url, and the command that shows exactly what was created.

Flags:
  --provider <provider>  google-drive (required)
  --type <kind>          doc or sheet (required)
  --title <title>        The file name (required)
  --folder-id <id>       A synced folder's Google id, or a folder inside one (required; connections list shows them)
  --content <markdown>   Doc: the text (- reads stdin)
  --values <json>        Sheet: rows of cells as JSON (- reads stdin)
  --json                 Print the tool's output as JSON

Examples:
  draft connections create --provider google-drive --type doc --title 'Q1 plan' --folder-id <id> --content '# Goals\\n- Ship it'
  cat plan.md | draft connections create --provider google-drive --type doc --title 'Q1 plan' --folder-id <id> --content -
  draft connections create --provider google-drive --type sheet --title Tracker --folder-id <id> --values '[["Name","Owner"],["Q4","Ana"]]'
`;
    default:
      return null;
  }
}
