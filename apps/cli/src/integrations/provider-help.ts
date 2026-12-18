// integrations/provider-help.ts — what one provider adds to `draft connections <command> --provider <name> --help`.
// A provider that needs more than the shared page adds its text here, keyed by provider and then by command.

const GMAIL_SEARCH = `Gmail:
  Searches the mailbox of the person you work for, newest first. Nothing is stored.
  --query takes Gmail search syntax, as in the Gmail search box:
    cal meeting            both words, anywhere in the message
    "cal meeting"          the exact phrase
    from:ada subject:plan  by sender and subject
    has:attachment         messages with a file
  --since and --until are added as after: and before:. Each result shows its id; read it with:
    draft connections read --provider gmail --message-id <id>
  Gmail, Google Calendar and Google Drive connect together: draft connections connect --provider google
`;

const GMAIL_READ = `Gmail:
  --message-id reads one message and --thread-id a whole thread, as plain text. Long text is cut at
  --max-bytes; the "More:" line holds the command for the rest. --message-id with --attachment-id
  downloads one attachment, in parts, as base64 (over 10 MB is refused).
`;

export const PROVIDER_HELP: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "google-drive": {
    list: `Google Drive: lists your synced folders and last sync. Add --available to browse folders and shared drives; --query filters names and --cursor continues the page.`,
    search: `Google Drive: --query searches stored file text. --include-history searches older versions; --file-id narrows to a file. --since and --until take ISO dates.`,
    edit: `Google Drive: --file-id is required. A Doc takes --old-text with --new-text, or --append-text. A Sheet takes --range, --values and --expected, or --append.`,
    read: `Google Drive: --file-id is required. --range with a Sheet reads live cells. Use --version or --as-of for history, --include versions to list captured versions, --include diff with --version to see what a version changed, and --max-bytes with --cursor for long files.`,
    join: `Google Drive: --folder takes a Google folder or shared drive id. Its files become shared company context.`,
    leave: `Google Drive: --folder takes a synced folder id from connections list. Captured files stay.`,
  },
  "google-calendar": {
    list: `Google Calendar: lists your calendars (id, name, your role, time zone, whether searches include it).`,
    search: `Google Calendar: lists the events that overlap --since to --until (default: from now) across your selected calendars, in start order. --query is optional and matches the title, description, location or a guest's email, whole words only. --since and --until take an ISO time with an offset or Z (2026-12-18T09:00:00-05:00), or a date, which means that day in UTC. --calendar-id limits it to one calendar. Each result shows its id and --calendar-id; read it with:
    draft connections read --provider google-calendar --event-id <id> --calendar-id <calendar-id>`,
    create: `Google Calendar: --type event with --title and --start. A timed event also needs --end; an all-day one (--all-day, dates) ends the next day unless you give --end (the day after the last day). A time with no offset needs --time-zone (default: the calendar's zone). --attendees takes comma-separated emails, --meet adds a Google Meet link, --recurrence takes a rule such as RRULE:FREQ=WEEKLY;COUNT=10 (join several lines with ;;). Guests see the event on their calendars at once; --email-guests also emails them. Example:
    draft connections create --provider google-calendar --type event --title 'Lunch' --start 2026-12-21T12:00:00-05:00 --end 2026-12-21T13:00:00-05:00 --attendees ada@example.com --meet`,
    edit: `Google Calendar: --event-id from search, with --calendar-id. Change --title, --location, --description, --add-attendees, --remove-attendees or --meet; to move it give --start and --end together. --response accepted|declined|tentative answers an invitation (on its own). For a repeating event, --scope is this, series or following (default: this for an occurrence, series for a series id). A guest can only use --response. Guests are emailed only with --email-guests.`,
    delete: `Google Calendar: --event-id from search, with --calendar-id. --scope this|series|following for a repeating event. If you were invited, this declines the event and removes it from your calendar. Guests are emailed only with --email-guests. Confirm with the person first.`,
    read: `Google Calendar: --event-id is required, from search. Add --calendar-id from the result (default: your primary calendar). Shows guests and their answers, your own answer, the Meet link, the repeat rule and the description. For an all-day event, end is the day after the last day.`,
  },
  gmail: { search: GMAIL_SEARCH, read: GMAIL_READ },
};

export const providerHelp = (provider: string | undefined, subcommand: string): string | undefined =>
  provider ? PROVIDER_HELP[provider]?.[subcommand] : undefined;
