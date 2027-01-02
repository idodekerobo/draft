# MCP and agent connections

Draft exposes the company brain to MCP-compatible agents through a remote, OAuth-protected HTTP server. The hosted endpoint is:

~~~text
https://api.draftai.us/mcp
~~~

Sign-in asks for the `read` and `write` OAuth scopes. Your agent works in your team's workspace, with your access. Tools that only read are marked read-only, and `routines.delete` is marked destructive, so your agent can ask you before deleting anything.

## Tools

### Workspace

| Tool | Input | Purpose |
| --- | --- | --- |
| `workspace.invite_link` | `{}` | Get or create the reusable workspace invite link. It expires after 30 days. Share it only with a teammate the person has approved. |

### Context and sources

| Tool | Purpose |
| --- | --- |
| `context.list` | List the workspace's available context dimensions. |
| `context.read` | Read one or more dimensions, or all current workspace documents. Pass `period` (with `dimensions: ["memory"]`) to read one day/week/month document from the chronological memory log instead of the whole thing. Pass `paths` to read exact documents. With `paths`, `history` (1 to 20) also returns the last versions that changed each document, with when, why and by which run. `versionId`, taken from a history entry, reads the context as it was at that version. |
| `context.export` | Return a download link to the full context as a zip of markdown files, plus the commands to fetch and unzip it. The link expires after 5 minutes and stops working if the user loses workspace access. The file bytes skip the model's context window, so prefer this over `context.read` when the user wants files on disk. |
| `sessions.list` | `{ provider?, since?, until?, limit?, cursor? }` — list interactive Draft app conversations newest first. `provider` is the harness id, such as `codex`; continue with `next_cursor`. |
| `sessions.read` | `{ session_id, after_seq?, limit? }` — read a Draft app session and a page of its events. Continue with `next_after_seq`. |
| `sessions.start` | `{ task, request_id, name?, team?, title?, harness?, model?, repo?, branch?, network?, watch? }` — start a cloud session for your owner. Give the full task: the new session sees nothing else. `name` is a short handle (lowercase letters, digits, `-`, `_`; up to 40) that is unique among the sessions you start; without one it is `agent-1`, `agent-2` and so on. A session works alone and reports back to you: its brief names only its lead. Give sessions the same `team` (same name rules) to have them work together: each is told who its teammates are and what they are doing and how to message them, and is told when a new teammate joins. Leave `team` out for unrelated tasks. `repo` and `branch` start it from a GitHub repository. Returns `name`, `session_id`, `url` and `watch_id`. A Draft session is told automatically when the reply is done, and when the session stops for a person's approval or answer. Any other caller polls `sessions.inspect`. The session is visible to your team. `harness` is `claude`, `codex` or `pi`. `claude` always runs. `codex` runs when the deployment has Codex cloud sessions on and the owner is the person who saved the workspace Codex login. `pi` and anything else are refused with `not_supported` and an explanation. A started session is a cloud session; a session can nest two levels, and one owner has at most five active started sessions. |
| `sessions.send` | `{ session_id, text, request_id, steer?, watch? }` — message a session you started, your lead or a teammate. `session_id` is a session id or, inside a Draft session, a name; `parent` or `lead` is the session that started you. The recipient sees who the message is from. It is delivered after the current reply unless `steer` is true, and a sleeping cloud session wakes up. `watch: true` tells you when its reply to this message is done (Draft sessions only). A session can send 20 messages a minute to other sessions. |
| `sessions.inspect` | `{ session_id, reply_seq?, reply_offset?, reply_limit? }` — by id or name: running or idle, open approvals, the last reply (one page of up to 8,000 characters; `last_reply_total_chars` is the whole length and `last_reply_next_offset` is where the next page starts, or null on the last page: pass it as `reply_offset` to read on; `reply_limit` up to 20,000; `reply_seq` reads the reply a cut note names), the sessions it started (`children`), its teammates (`siblings`: sessions with the same parent and the same team, with what each is doing; empty for a session with no team), and `url` and `last_reply_url`. Give a person `last_reply_url` to show them the answer. |
| `sessions.interrupt` | `{ session_id, request_id, children? }` — stop a session's current work and stop telling you about it. `children: true` also stops the sessions it started. |
| `sessions.watch` | `{ session_id, input_id? }` — be told when a session's reply to a message is done. Only for sessions you did not start (`sessions.start` already watches), and only available to Draft sessions: Home and cloud sessions. Anyone else gets `watch_unavailable`. |
| `sessions.answer` | `{ session_id, request_id?, answer?, answers?, decline? }` — answer a question one of your owner's sessions asked a person, when the person you work for has told you what to say. `answer` is the answer in words for a request with one question; `answers` is by question key. `request_id` is needed only when the session has more than one open request. Only questions: approving a tool or a plan is a person's decision, and the call is refused with `needs_person`. The answer shows as given by Draft. |
| `sources.list` | `{ provider?, type?, since?, until?, limit?, cursor? }` — browse active ingested source items without a content query. Use `type: ["coding_session"]` to list captured coding sessions; continue with `next_cursor`. |
| `sources.search` | Full-text search across stored source items (Slack, GitHub, meetings, captured coding sessions). Filter by provider, type and date. |
| `sources.read` | Read one source item by ID, in the default or another captured representation. `structured` returns the provider's own fields. |

### Rooms

Rooms are Draft's own chats: channels, which everyone in the workspace can read, and group chats and direct messages, which only their members can read. They are not Slack channels.

| Tool | Input | What it does |
|---|---|---|
| `rooms.list` | `{}` | The rooms you can read, with unread counts, and `people`: the teammates and their ids. A routine sees channels and the group chats its owner is in, never direct messages. |
| `rooms.read` | `{ roomId, threadRootId?, before?, limit? }` | Messages in a room, or the replies in one thread, with their reactions and who added them. |
| `rooms.post` | `{ roomId, text?, threadRootId?, fileIds?, messageId?, reaction? }` | Post a message, reply in a thread, or react to a message. The message shows that an agent wrote it, and for whom. Repeat `messageId` to retry without posting twice. |
| `rooms.create` | `{ kind, name?, memberIds? }` | Create a channel (`kind: "channel"`), or a DM or group chat (`kind: "dm"`). Not open to routines. Returns `room` and `created`. |
| `files.create` | `{ roomId, name, sizeBytes, metadata? }` | Start adding an image, PDF, text file or MP4, up to 50 MB. `PUT` the bytes to `uploadUrl`, then pass `fileId` to `rooms.post`. |

**Reactions.** Call `rooms.post` with `roomId` and `reaction: { toMessageId, emoji, remove? }`, and nothing else. `toMessageId` can be a top-level message or a reply. `emoji` is one whole emoji, such as `👍`. An agent's reaction is kept apart from its person's own, and shows as "Sam's agent". Reactions send no push and do not mark a room unread. A message takes up to 100 different emoji.

**Finding people to add.** `memberIds` takes the ids in `people` from `rooms.list`. The ids from `people.find` are different and are refused with `member_not_found`. One other person makes a DM, and asking again returns the same one. Two or more make a group chat, which needs a `name`; each call makes a new one. A channel takes no `memberIds`, because everyone can read it. A room cannot be renamed, archived or have its members changed yet. Your cloud sessions create rooms as you, like your own MCP client. Routines cannot create rooms.

A **short** is a vertical video update. Send it as an `.mp4` with `metadata`: `type: "short"`, `title`, `summary`, `script`, `durationSeconds` and `sources` (source item ids you can read). You also get `coverUploadUrl` for its cover JPEG.

A routine can post only in the channels its settings name (`postRooms`), at most 10 times a run. It can react in the same channels, and each reaction counts toward those 10. Posts appear in Activity, without their text; reactions do not. A post in a group chat or direct message appears only in its owner's Activity.

#### Room webhooks

A [room webhook](./webhooks.md) lets an outside server post into one channel. These tools are for a person's own agent. Routines cannot use them.

| Tool | Input | What it does |
|---|---|---|
| `webhooks.list` | `{}` | Each live webhook's name, channel, URL, who made it and when it was last used. Never the secret. |
| `webhooks.create` | `{ roomId, name }` | Make a webhook for a channel. Returns its URL and the secret, shown only now. |
| `webhooks.revoke` | `{ webhookId }` | Turn a webhook off for good. Its messages stay. Destructive: confirm with the person first. |

The secret passes through your agent, so it can appear in that agent's own transcript.

### Routines

A routine is work Draft runs once, on a repeating schedule, on events (such as a merged pull request or a new Linear issue), or when someone presses Run now. See [Routines](./routines.md) for how these appear in the app.

| Tool | Input | Purpose |
| --- | --- | --- |
| `routines.options` | `{}` | Available triggers and provider connections, schedule presets, agents, Slack channels and GitHub repos, and the rules for `steps`. Call it before `create` or `update` from your MCP client. |
| `routines.list` | `{ taskId?, kind?, status?, createdBy? }` | Routines with full settings, or one by `taskId`. `kind` is `once`, `recurring` or `event`; `status` is `upcoming` or `fired`; `createdBy` is `me` or `anyone`. One-time routines are hidden from the default list. A routine split into steps lists them in `agent.steps`. |
| `routines.create` | `{ title, prompt, harness, when, ... }` | Create a routine and return the saved routine. `harness` is required for a person; a routine run can inherit it from its parent. Pass `steps` to split the routine into ordered steps. |
| `routines.update` | `{ taskId, patch }` | Change only the supplied fields. Timing and triggers go under `patch.when`. `postChannels: null` and `github: null` remove that access. `steps` replaces the whole step list, and `steps: null` removes it. |
| `routines.delete` | `{ taskId }` | Delete a routine, including cancelling a pending one-time routine. Destructive: confirm with the person first. |
| `routines.run` | `{ taskId }` | Request an immediate run, including on paused routines and one-time routines that already fired. Returns `sessionId` when started, or `queued: true` and `sessionId: null` when queued behind active work. |
| `routines.runs` | `{ taskId, cursor?, sessionId?, transcript?, steps?, stepRunId? }` | Runs, newest first, 50 at a time: status, what started it, result and skip reason. Pass `nextCursor` as `cursor` for older runs. With `sessionId`, return one run; add `transcript: true` for its transcript, using the transcript's own `nextCursor` for more. Add `steps: true` with `sessionId` to list the run's steps and their step runs (item, status, cost, documents changed). Add `stepRunId` with `transcript: true` to read one step run, a page at a time. |

#### Set timing with `when`

`when` takes one of these shapes:

| Shape | Example | Meaning |
| --- | --- | --- |
| Delay | `{"in":"2h"}` | Run once after a positive whole number of minutes, hours or days (`m`, `h`, `d`). |
| Timestamp | `{"at":"2026-12-01T09:00:00-05:00"}` | Run once at an ISO timestamp with a timezone offset. |
| Preset schedule | `{"schedule":{"preset":"daily","time":"09:00","timezone":"America/New_York"}}` | Repeat on a preset schedule. |
| Custom schedule | `{"schedule":{"cron":"0 9 * * 1-5","timezone":"America/New_York"}}` | Repeat using a cron expression and timezone. |
| Events only | `{"schedule":null,"events":["linear.issue_created"]}` | Run on events, without a repeating schedule. |
| Schedule and events | `{"schedule":{"preset":"hourly"},"events":["linear.issue_created"]}` | Run on either the schedule or matching events. |

One-time runs must be in the future, at most 365 days away. A one-time `when` cannot include a schedule or events. On update, a rule's omitted `schedule` or `events` is unchanged. Send a complete schedule object to change it; use `when.schedule: null` to turn it off, or `when.events: []` to remove triggers. `enabled: false` pauses automatic runs. A fired one-time routine needs a new `when` time to be scheduled again.

For example, call `routines.create` with:

~~~json
{
  "title": "Check PR",
  "prompt": "Check the review status of acme/api PR #42 and report remaining blockers.",
  "harness": "claude",
  "when": {"in": "2h"}
}
~~~

To reschedule it, call `routines.update` with:

~~~json
{"taskId":"<routine id>","patch":{"when":{"in":"2h"}}}
~~~

To list your pending one-time routines, call `routines.list` with `{"kind":"once","status":"upcoming","createdBy":"me"}`. Returned routines include `kind`, `runAt`, `firedAt`, `madeByAgent`, `createdByRunId` and `visibility`. `missingConnections` names triggers or access that cannot work until their provider is connected.

The old top-level schedule fields are no longer accepted. Send timing in `when`; update older CLI or desktop clients before creating or editing routines.

#### Split a routine into steps

Pass `steps` to `routines.create` or `routines.update` for work that has stages. The steps run one after another, each in its own agent run, and a later step reads the answers of the steps named in its `inputsFrom`. Without `steps`, the routine runs as one agent. `prompt` stays required: it is the goal of the whole routine.

A step needs only a `key` and a `prompt`:

| Field | Meaning |
| --- | --- |
| `key` | Names the step. Lowercase letters, digits and underscores, starting with a letter, up to 32 characters. Unique in the list. |
| `prompt` | What the step does. A self-contained brief: the step's run cannot see the conversation or other steps, except those in `inputsFrom`. |
| `harness` | The agent this step runs on, from `routines.options`. Default `null`: the routine's agent. A step on another agent uses that agent's default model and effort unless it names them. |
| `model` | A model of the step's agent, from `routines.options`. Default `null`: that agent's default model. |
| `effort` | A reasoning effort the step's model accepts, from `agents[].models[].reasoningEfforts`. Default `null`: the routine's effort on the routine's agent, else the model's default. |
| `fanOut` | `{"over":"none"}` runs the step once (default). `{"over":"context_documents","filter":"all_stable"}` or `"with_new_evidence"` runs it once for each document in the company context. |
| `inputsFrom` | Keys of earlier steps whose answers this step reads. |
| `allowPartial` | `true` lets the routine go on when some runs of a fanned-out step fail, as long as one succeeds. |
| `permissions` | Tools the step may use. It can only narrow the routine's own. Left out, it may use all of them. |

A list has at most 10 steps. A step cannot fan out over source batches; that is only for the context update routine, whose steps are fixed. `create` and `update` refuse a list with a repeated key, an unknown model, an `inputsFrom` that names a later step, or tools the routine does not have, and answer with `invalid_input` and the field.

An update sends the whole list. To change one step, read the routine with `routines.list`, change the list and send all of it. `steps: null` removes the steps.

~~~json
{
  "title": "Decision digest",
  "prompt": "Write the weekly decision digest for the team.",
  "harness": "claude",
  "when": {"schedule": {"preset": "weekly", "weekday": "fri", "time": "16:00", "timezone": "America/New_York"}},
  "steps": [
    {"key": "collect", "prompt": "List every decision made this week in the sources."},
    {"key": "write_up", "prompt": "Write the decisions up for the team.", "inputsFrom": ["collect"]}
  ]
}
~~~

#### Follow-ups from routine runs

Routine runs can call `routines.create`, `update`, `delete`, `list`, `run` and `runs` under their granted permissions. `routines.options` is for people and their MCP clients. A child belongs to the parent run's person and inherits omitted settings from its parent routine; model and reasoning effort are inherited only when the harness matches. The prompt must be self-contained because the future run cannot see the scheduling conversation.

Runs cannot grant wider access, change routines outside their permitted descendant chain, or start their own routine again. Limits include five creates and five Run now requests per run, three levels of nesting, at least an hour between repeats for schedules made by runs, and a cap of 20 pending one-time routines made through MCP or routine runs when a run creates another. The hourly rule limits frequency, not run duration; it does not apply to one-time delays or schedules people create.

`create` and `update` refuse settings that cannot work yet, and explain why:

| Code | Meaning |
| --- | --- |
| `<provider>_not_connected` | A trigger or access needs a provider the workspace hasn't connected, for example `linear_not_connected`. Offer to connect it with `connections.connect`. |
| `claude_not_connected`, `codex_not_connected` | That agent isn't connected for routines in this workspace. |
| `claude_needs_reconnect`, `codex_needs_reconnect` | That agent's routine login needs reconnecting. |
| `too_far_ahead`, `in_the_past` | Choose a future one-time date within 365 days. |
| `depth_limit`, `limit_reached`, `too_many_pending`, `too_frequent` | A routine run reached a follow-up limit. |
| `no_owner`, `not_permitted` | The run has no person to act for, or lacks permission for that operation. |

A routine runs as the person who created it. A run started by an event only sees that event's source if its creator can see it; otherwise the run is recorded as skipped, with a reason. Private routines are hidden from other people, including reads and changes by ID.

To follow a started run, call `routines.runs` with its returned `sessionId` until its status is no longer `running`. A queued response has no session ID yet; check the routine's runs for the new run after active work ends.

#### Changing context

`context.edit` is open to a signed-in person, their MCP client and agent runs. `context.write` is for agent runs only. A run may be limited to some paths (`pathPrefixes`), and a change outside them is refused.

| Tool | Input | Purpose |
| --- | --- | --- |
| `context.edit` | `{ path, summary, reason?, edits: [{ old_text, new_text }] }` | Change part of one existing document. Each edit replaces `old_text`, which must occur exactly once, with `new_text`; an empty `new_text` deletes it. Up to 50 edits apply in order and are saved together, only if all apply. It needs no sha: if another writer changed a different part of the document, the edits still apply (up to 3 tries). The CLI command is `draft context edit`. |
| `context.write` | `{ summary, reason, changes: [{ path, content, baseSha? }] }` | Agent runs only. Create a document or replace one whole. Send the complete content, with the document's sha as `baseSha` (`null` for a new document). A change to a document that changed since you read it returns the current content and sha; merge and write again, or drop it. |

`reason` (up to 4,000 characters) says why; `summary` (up to 500) is the feed line. A run must give a `reason` and is refused with `reason_required` otherwise; a person who leaves it out gets the summary. A value over its limit is refused with `text_too_long`, naming the limit and the length sent. The server records the text each change removed and added, never the model. Every saved document adds a row to the context log; read it with `context.read` (`paths` with `history`, or `historySearch` to search reasons and changed text across documents). The log keeps removed and added text in full. A read cuts each to 2,000 characters and sets `truncated`; pass an entry's `id` as `logId` to read it whole.

`context.edit` refuses with `document_not_found` (the path does not exist), `old_text_not_found` or `old_text_not_unique` (add surrounding text to make it unique). Each refusal message names the edit (counted from 1), the path and what to do next. Nothing is saved when any edit is refused. A run that has hit 5 conflicted writes is told to stop retrying. Each saved change adds one `context_updated` event: the actor is the person for an edit made by a person or their MCP client, and the run for an edit made by a run.

### Activity

| Tool | Input | Purpose |
| --- | --- | --- |
| `activity.list` | `{ cursor?, since?, types?, mine?, expand? }` | Everything the workspace's agents have run, newest first, 50 at a time. `since` (an ISO time) keeps only runs and events from then on. `types` lists these workspace event types instead, such as `context_updated`, `question_asked`, `question_answered`, `file_created`, `file_edited`, `file_commented`; each event names its actor: a person, an agent run, or the system. `mine` keeps only events you caused. A question event has `question`: its text, key, state, assigned person and answer. When `types` includes `question_asked`, the first page also has `openQuestions`, every open question however old. A file event has a `payload` (the provider, file, versions, and counts, never text) and `seeChange`: the exact call that shows what changed. Run it as written. Runs may call it too, and see only the private events their own person may see: routine runs, context updates, session summaries and interactive sessions, with status, timing and result. Pass the returned `nextCursor` as `cursor` for older runs. This is the same list as the Activity page. The first page also has `upcoming`: pending one-time routines ordered by their scheduled time, with who set each one. If that read fails, past runs still return with `upcomingError: true`. Pass `expand: "steps"` to nest each run's steps under it. |

Run rows include `routineKind` (`once`, `rule` or `null`) and `createdRoutines`, the visible routines each run created. An Upcoming item includes `id`, `title`, `runAt`, `timezone` and `setBy`, which identifies a person or parent routine. Later pages omit Upcoming.

### Connections

| Tool | Input | Purpose |
| --- | --- | --- |
| `connections.list` | `{ provider?, available?, query?, limit?, cursor? }` | Every provider (GitHub, Slack, Linear, Fireflies, Granola, Claude Code, Google): `connected`, `pending` (saved, waiting for its first event), `needs_reconnect` or `not_connected`; what it brings in; which routine triggers and abilities it unlocks; how to connect it; and `actions`, the verbs you may call on it with their fields. With `provider: "github"`, `repositories` lists the connected repositories as `owner/name`, or `repositoriesError` says GitHub did not answer. For Slack, `channels` lists the channels the bot has joined. With `provider: "slack"` and `available: true` (people only) it also returns `available`: every public channel as `{ id, name, memberCount, joined }`, biggest first, so you see the channels the bot is in and the ones it could join. `limit` is 1 to 100 (default 50), `query` narrows by name, and `available.nextCursor` is the `cursor` for the next page, or `null` on the last. |
| `connections.connect` | `{ provider }` | Start connecting a provider. Answers `{ status: "action_required", url, expiresAt }`. Your agent gives you the link, and you sign in or enter the key on that page in the Draft app. The link works once, only for you, for 15 minutes. Answers `{ status: "connected", message }` with no link if it already is, and `{ status: "pending", message }` if it is saved and waiting for its first event. |
| `connections.disconnect` | `{ provider, accountKind?, confirm? }` | Disconnect a provider you connected. Without `confirm` it answers `{ status: "confirmation_required", stops, message }` and changes nothing. With `confirm: true` it disconnects. |
| `connections.join` | `{ provider, channels?, folders? }` | Slack: have the bot join public channels (`channels`), by id or `#name`. It changes only the channels you name and answers which it joined (`changed`), which it was already in (`unchanged`) and which failed (`failed`). A provider that syncs folders takes `folders`. People only. |
| `connections.leave` | `{ provider, channels?, folders? }` | Slack: have the bot leave public channels, by id or `#name`. Draft stops reading them, and messages it already read stay. Answers `changed`, `unchanged` and `failed` like join. People only. |
| `connections.read` | `{ provider, channel?, limit?, messageId?, threadId?, attachmentId?, fileId?, range?, version?, asOf?, include?, meetingId?, content?, fromTime?, eventId?, calendarId?, maxBytes?, cursor? }` | Read from a connected provider. Each provider takes its own fields and refuses a call that lacks them: Slack reads a channel id or `#name` the bot has joined (`channel`, `limit`). Google Calendar reads one event (`eventId`, and the `calendarId` a search result shows). Fireflies and Granola read one meeting (`meetingId`, `content` of `notes` or `transcript`). `connections.list` shows what each provider takes. |
| `connections.search` | `{ provider, query?, content?, since?, until?, limit?, cursor?, fileId?, includeHistory?, calendarId? }` | Search a provider that supports it. Answers `{ provider, content, results: [{ id, title, snippet, date, ... }], nextCursor }`; pass `nextCursor` as `cursor` for the next page. Gmail and Google Drive need `query`. Google Calendar lists the events that overlap `since` to `until` (see Google Calendar below). Fireflies and Granola omit `query` to list recent meetings, and take `content` (`notes`, `transcript`, or `title`) when `query` is set. A routine cannot search Fireflies or Granola. Slack has no live search: use `sources.search` with `provider: "slack"` for messages Draft stored. |
| `connections.post` | `{ provider, channel?, fileId?, commentId?, text }` | Post through a connected provider. Slack: `channel` and `text`. Google Drive: `fileId` and `text` comment on a file; add `commentId` to reply. Draft adds an attribution line. |
| `connections.create` | `{ provider, type, title, folderId, content?, values? }` | Create a file. Google Drive only: a Doc (`content` is markdown) or a Sheet (`values` is rows of cells) in a synced folder. |
| `connections.edit` | `{ provider, fileId, oldText?, newText?, appendText?, suggest?, range?, values?, expected?, append? }` | Change a file. Google Drive only: a Doc or a Sheet. See [Google Drive](#google-drive). |

For GitHub, the page's Connect button takes you to GitHub to authorize Draft, then lets you pick an account. An app
that is already installed connects without reinstalling. You can connect your own account, or an organization where
you are an admin.

Your agent never sees your keys: you enter them on the Draft page the link opens. Every refusal names what would have worked, such as the channels the bot has joined.

### Google Calendar

Your calendar is private to you. Every call uses your own Google login, and Draft stores
nothing. Pass `provider: "google_calendar"`. `connections.list` shows your calendars (id,
name, role, time zone, `selected`, `writable`).

- **`connections.search`** lists the events that overlap `since` to `until` across your primary
  and selected calendars, in start order. `since` and `until` take an ISO time with an offset or
  `Z`, or a date (that day in UTC). Without `since`, the window starts now. `query` is optional
  and matches the title, description, location or a guest's email, whole words only.
  `calendarId` limits it to one calendar. A repeating event shows as separate occurrences.
  `limit` is 1 to 50 (default 20). Pass `nextCursor` back with the same filters.
- **`connections.read`** takes `eventId` and the result's `calendarId` (default: primary). It
  shows guests and their answers, your own answer, `meetLink`, the repeat rule and the description
  (cut at 4,000 characters). For an all-day event, `end` is the day after the last day.
- **`connections.create`** with `type: "event"`: `title`, `start`, `end`, and optionally
  `timeZone`, `allDay`, `attendees`, `location`, `description`, `meet`, `recurrence` (such as
  `RRULE:FREQ=WEEKLY;COUNT=10`) and `calendarId`. A time with no offset needs `timeZone`; it
  defaults to the calendar's zone. You can only create on a calendar you can change.
- **`connections.edit`** takes `eventId` and the fields to change. To move an event, give `start`
  and `end` together. `response` (`accepted`, `declined`, `tentative`) answers an invitation and
  cannot go with other changes. A guest can change only their own response.
- **`connections.delete`** removes an event. If you were invited, it declines the event and
  removes it from your calendar.
- **Repeating events:** `scope` is `this` (one occurrence), `series` (all of them) or `following`
  (this one and every later one). The default is `this` for an occurrence id and `series` for the
  series' own id. Editing the series overwrites later occurrences that were changed one by one,
  and the result says how many (`exceptionsReplaced`). `following` starts a new series and ends the
  old one, so guests' answers reset to needs action. `following` is not available for `response`.
- **Email:** guests see a created, changed or deleted event on their own calendars at once, even
  with no email. Pass `emailGuests: true` to also email them. The default is no email.
- **Audit:** the audit row keeps ids, counts and flags, never a title, description or address.
  Calendar writes leave no workspace event, because the calendar is private.

An administrator must enable the Google Calendar API in the Google Cloud project and add both
Calendar scopes to the consent screen before testing.

### Google Drive

Pass `provider: "google_drive"` to `connections.search` or `connections.read`.
Every workspace member can read shared stored files. Choose synced folders on
Connections → Google Drive → Edit or use `connections.join` with `folders` (Google
folder ids). `connections.leave` takes the synced folder ids from `connections.list`.
Use `connections.list` with `provider: "google_drive", available: true` to browse
folders and shared drives; `query` filters names and `nextCursor` continues the page.
A run needs a per-provider grant to search or read. Folder changes are for people.

**Writes.** `connections.create`, `connections.edit` and `connections.post` change
files. Each one uses the asker's own Google login, works only on files inside
synced folders, and leaves a workspace event (`file_created`, `file_edited`,
`file_commented`). Each result has `seeChange`: the exact call that shows what
changed. A run is capped per run: 5 creates, 20 edits and 10 comments by default.

| Tool | Input | Behavior |
| --- | --- | --- |
| `connections.read` | `{ provider: "google_drive", fileId, version?, asOf?, include?, maxBytes?, cursor? }` | Read a captured version. `version` is a version ID or `latest` (default). `asOf` is an ISO time; it cannot be combined with `version`. `include: ["versions"]` adds paged captured versions and short change summaries. Returns `versionId`, `capturedAt`, `versionCount`, `firstCapturedAt`, `lastCapturedAt`, `source` and `content`. `maxBytes` is 1 KB–256 KB, default 32 KB. Pass `nextCursor` with the same request to continue. |
| `connections.read` | `{ provider: "google_drive", fileId, version, include: ["diff"] }` | What changed in one captured version, compared with the one before it. A Doc returns changed lines with their section. A Sheet returns the changed cells and their A1 range. A version that is not the newest also returns `current` and `nextStep`. `diff` needs `version`. |
| `connections.read` | `{ provider: "google_drive", fileId, range }` | Read the live cells of a Sheet, such as `'Tracker'!A1:C2`. The values come back in the shape `connections.edit` takes as `expected`. |
| `connections.create` | `{ provider: "google_drive", type: "doc" \| "sheet", title, folderId, content? \| values? }` | Create a Doc from markdown (headings, bullets, bold, italic and links) or a Sheet from rows. The folder must be synced. Returns `fileId`, `url` and `seeChange`. If a Sheet is made but not filled, the result says so with `filled: false`. |
| `connections.edit` | `{ provider: "google_drive", fileId, oldText, newText }` | Doc: replace text. Copy `oldText` exactly from `connections.read`, from one paragraph. It must match once. `newText` is markdown. Plain text inside a heading or list item keeps that style. To change a heading or list, give the whole paragraph. |
| `connections.edit` | `{ provider: "google_drive", fileId, appendText }` | Doc: add markdown as new paragraphs at the end. |
| `connections.edit` | `{ provider: "google_drive", fileId, oldText, newText, suggest: true }` | Doc: leave the change as a suggestion for a person to accept. Text, headings and links only. Use it only when asked. |
| `connections.edit` | `{ provider: "google_drive", fileId, range, values, expected }` | Sheet: write cells. `values` is the exact size of `range`. `expected` is the current cells, from `connections.read` with `range`. The write is refused if the cells changed or hold a formula. Cells are written as typed, never as formulas. |
| `connections.edit` | `{ provider: "google_drive", fileId, range, values, append: true }` | Sheet: add rows after the table. `expected` is not needed. |
| `connections.post` | `{ provider: "google_drive", fileId, commentId?, text }` | Comment on a file, or reply to a comment. `connections.read` shows comment and reply ids as `[comment c1]` and `[reply r1]`. |
| `connections.search` | `{ provider: "google_drive", query, fileId?, includeHistory?, since?, until?, limit?, cursor? }` | Search shared Drive files. `includeHistory` defaults to false; set it to find text in superseded versions. Each hit names its version and capture time. `limit` is 1–50, default 10. Continue with `nextCursor`. |

Latest reads fetch live when the owning connection's last successful sync is
older than five minutes, using the asker's own Drive login. New content is stored
under the connection that owns the captured file. Without your own Drive login,
Draft returns the stored copy with `source: "stored"` and `stale: true`. Historical
reads always use captured versions. At most 10 live refreshes per user per minute
are allowed in each backend process. Only versions Draft captured exist; edits
between syncs may merge into one captured version.

| Error | Meaning |
| --- | --- |
| `drive_not_connected` | Connect Google Drive to browse or sync folders. Stored shared files remain readable without your own login. |
| `google_reconnect_required` | Google access expired or was revoked; reconnect Google. |
| `calendar_not_connected` | Connect Google to let your agent use your calendar. |
| `calendar_not_found` | The event or calendar does not exist, or you cannot open it. |
| `calendar_forbidden` | Google Calendar refused the request. The message is Google's own. |
| `calendar_rate_limited` | Google Calendar is limiting requests. Try again in a minute. |
| `calendar_read_only` | You can only read that calendar. Choose one marked `writable`. |
| `guest_can_only_respond` | You are a guest on the event, so you can only change your `response`. |
| `not_a_guest` | You were not invited to the event, so there is no answer to give. |
| `drive_folder_already_synced` | Another connection already syncs that folder. The folder browser names its owner. |
| `drive_no_version_at_time` | The requested time precedes the first capture. |
| `drive_version_not_found` | The requested captured version does not exist. |
| `invalid_input` | Invalid arguments, including passing both `version` and `asOf`, or `include: ["diff"]` without `version`. |
| `drive_outside_synced_folder` | The file is not inside a synced folder. Sync its folder first. |
| `drive_folder_unknown` | Draft could not tell which folder holds the file. |
| `old_text_not_found`, `old_text_ambiguous`, `old_text_spans_paragraphs` | `oldText` must match once, inside one paragraph. Copy it from `connections.read`. |
| `pending_suggestion` | The text has a pending suggestion. A person must accept or reject it first. |
| `doc_changed` | The Doc changed after Draft read it. Read it again and retry. |
| `expected_required`, `expected_mismatch`, `range_size_mismatch`, `formula_cell` | A Sheet write was refused. `expected_mismatch` returns the current cells. |
| `drive_write_may_have_applied` | Google failed in a way that may have saved the change. Read the file before retrying. |
| `limit_reached` | The run used its cap of creates, edits or comments. |

### Gmail

Gmail is a provider of `connections.search` and `connections.read`: pass `provider: "gmail"`. It reads the Gmail of the person who connected Google, live, with that person's own Google login. Nothing is stored in Draft. Connect Google first (`connections.connect` with `google`, or `draft connections connect --provider google`). `connections.list` then shows Gmail's verbs and fields under the Google connection.

| Call | Input | Purpose |
| --- | --- | --- |
| `connections.search` | `{ provider: "gmail", query, since?, until?, limit?, cursor? }` | Search with Gmail search syntax (`from:`, `subject:`, `has:attachment`, ...). `cal meeting` needs both words, `"cal meeting"` the phrase. `since` and `until` are ISO dates. `limit` is 1 to 50 (default 20). Returns `results` (id, threadId, title as the subject, from, date, snippet), newest first, and `nextCursor`. |
| `connections.read` | `{ provider: "gmail", messageId? \| threadId?, maxBytes?, cursor? }` | Read one message or a whole thread, with plain-text bodies and a list of attachments. Pass exactly one id. Bodies are cut to `maxBytes` (default 32 KB). When `truncated` is true, pass `nextCursor` as `cursor` with the same id for the rest. |
| `connections.read` | `{ provider: "gmail", messageId, attachmentId, maxBytes?, cursor? }` | Download an attachment that the message listed, as base64. Each part is up to `maxBytes` (default 256 KB). When `truncated` is true, pass `nextCursor` as `cursor` for the next part. Attachments over 10 MB are refused. |

A routine can use these only when its owner turns on **Read my Gmail** (`canReadGmail: true` in `routines.create` or `routines.update`). The routine then holds `connections.list`, `connections.search` and `connections.read` for `gmail`, and reads the owner's Gmail, never anyone else's. Turning it on is refused with `gmail_not_connected` until the owner connects Google. A session that searched or read Gmail has a private summary.

| Code | Meaning |
| --- | --- |
| `google_not_connected` | You haven't connected Google. Offer to connect it with `connections.connect`. |
| `google_reconnect_required` | Your Google login stopped working. Connect Google again. |
| `gmail_requires_person` | The call does not act for a person, so there is no mailbox to read. |
| `gmail_not_found` | The message or attachment does not exist, or you cannot open it. |
| `gmail_rate_limited` | Gmail is limiting requests. Try again in a minute. |
| `attachment_too_large` | The attachment is over 10 MB. |

### Meetings

Fireflies and Granola are providers of the same `connections.search` and `connections.read` tools. Pass `provider: "fireflies"` or `provider: "granola"`. Each call uses the signed-in person's own connection and returns the provider's answer live. Nothing is stored, and no audio or video URL is returned. A routine cannot call these, even when `connections.list` shows the verbs to a person. Connect first with `connections.connect`.

A Granola workspace key is not a substitute for the person's own key. Granola's API also needs a Business or Enterprise plan, and a key created for "Notes by ID" cannot list recent meetings.

| Call | Input | Purpose |
| --- | --- | --- |
| `connections.search` | `{ provider, since?, until?, limit?, cursor? }` | Recent meetings. Omit `query` and `content`. `limit` is 1 to 50 (default 20); Granola refuses more than 30. Returns `content: null`, `results` (`id`, `title`, `date`, empty `snippet`) and `nextCursor`. |
| `connections.search` | `{ provider, query, content?, since?, until?, limit?, cursor? }` | Search. Granola defaults `content` to `notes` and refuses `title`. Fireflies defaults `content` to `title` and refuses `notes`, because it cannot search summaries. Transcript search on Granola also returns up to two `passages`, each `{ text, startTime }`. The response includes the `content` actually used. |
| `connections.read` | `{ provider, meetingId, content?, fromTime?, maxBytes?, cursor? }` | One meeting. `content` defaults to `notes`. `title` is refused. `fromTime` is only for a Granola transcript, and it is a passage `startTime` from search. Text is paged with `maxBytes` (default 32 KB) and `nextCursor`. |

`since` and `until` are ISO dates. A date-only Granola `until` is midnight UTC at the start of that day, so it leaves out meetings later that day. Fireflies dates filter when the transcript was created, not when the meeting started. Granola can omit a meeting from both the recent list and search until its summary exists. A Granola page can include `incomplete: true` when the provider has not finished the search.

| Code | Meaning |
| --- | --- |
| `not_connected` | You have not connected that provider yourself. Connect it, then retry. |
| `reconnect_required` | The saved key stopped working. Connect it again. |
| `meeting_requires_person` | A routine called it, or the call does not act for a person. |
| `invalid_input` | A field this provider does not take, such as `content` on a recent list, Fireflies `notes` search, Granola `title` search, or `fromTime` on notes. |
| `invalid_cursor` | The cursor was not returned for this request. Pass `nextCursor` from the previous page. |
| `not_found` | That meeting does not exist, or its Granola summary is not ready yet. |
| `transcript_unavailable` | A Granola admin has turned this access off. |
| `rate_limited` | The provider is limiting requests. Try again in a minute. |

### Cloud environment

A workspace's one cloud environment sets up the sandboxes of every cloud session, Home computer and routine run. See
[the CLI reference](./cli.md#cloud-environment-draft-cloud) for how the setup script, allowed hosts and secrets work.

| Tool | Input | Purpose |
| --- | --- | --- |
| `cloud.read_environment` | `{}` | The setup script, system packages, allowed hosts, secret names and what is built in. Never a value. |
| `cloud.update_environment` | `{ setup_script?, system_packages?, allowed_destinations? }` | Replace the script, the `apt` package list or the `host:port` entries. Read first, and send the whole new value. Cloud sessions and routines can use it. |
| `cloud.set_secrets` | `{ secrets: { NAME: value } }` | Add or replace secrets. Only for a person's own agent, never one in a sandbox. A value passed here goes through the model and its transcript, so `draft cloud secrets set NAME` is safer. |
| `cloud.unset_secrets` | `{ names }` | Remove secrets. Only for a person's own agent. |

### Skills and people

| Tool | Purpose |
| --- | --- |
| `skills.list`, `skills.read` | List and read shared workspace skills. |
| `skills.add` | Create a new shared skill. Fails with `duplicate_name` if the name exists. |
| `skills.update` | Replace an existing skill's content and fields. Fails with `skill_not_found` if the name does not exist. |
| `skills.delete` | Remove a skill from the workspace. A client asks before it runs, because the tool is marked destructive. Fails with `skill_not_found` if the name does not exist. |
| `people.find`, `people.create`, `people.approve`, `people.reject` | Find the workspace's people, add people, and approve or reject a pending one. |
| `people.update` | `{ personId, provider, externalId?, replaces?, remove?, handle?, evidence? }`. Record another way to recognise a known person (a Slack id, an email), correct one, or remove one. Give `externalId` to add, `externalId` and `replaces` to swap a wrong id for the right one in one step, or `remove` alone to remove one. What you add is a guess until a connection sees the same id, so it cannot be used to message them. Only a guess can be removed or replaced: an id that comes from a workspace member or a connection is kept in step with that source, and the tool refuses it with `identity_trusted`. `identity_taken` means the id belongs to someone else; an id someone else owns reads as `identity_not_found`. |

Notification retries preserve each saved channel state (`queued`, `sent`, `delayed`, `delivered`, `bounced`, `complained`, or `failed`). Concurrent calls claim each channel once. A channel with `recording_error` could not be claimed and was not sent by that call; other channels can succeed. Queued deliveries may be in progress or have uncertain provider acceptance and are never automatically resent. When a queued delivery has no provider ID, status returns `refreshed: false`; inspect provider records rather than using a new key to force another send. Provider requests retry with the same key within a bounded attempt budget. Webhooks and automated reconciliation are not included yet.

`people.create` automatically attempts to notify admins when it creates a pending person. That approval notice is generated by Draft; the agent does not compose it or make a separate `notifications.send` call. `people.update` only records, corrects, or removes an identity: it does not send a message or make a guessed identity trusted.

#### Home and notifications

| Tool | Input | Purpose |
| --- | --- | --- |
| `home.needs_you` | `{}` | What needs the caller now, newest first: open approvals, questions an agent asked them, their open to-dos and other action notifications, and failed sends from routines they own. Returns the total count and the rows. Reading changes nothing. A person only. |
| `notifications.list` | `{ needsAction?, state?, limit? }` | The caller's own notifications, newest first, up to 100. Each has a `type` and `needs`: what the caller must do (`ack`, `answer` or `choose`), or null when nothing waits on them. Filter to those that need action, or by `state` (`open`, `done`, `not_mine`, `retracted`). A person only. |
| `notifications.respond` | `{ notificationId, action, message?, evidence? }` | Change a notification. The recipient uses `answer` (a question; `message` is the answer), `done` (never a question), `not_mine` (a to-do or question) or `undo` (takes back `done` or `not_mine`). A person's answer is final against agents; they can answer again to correct it. An agent run uses, on an open question only, `settle` (`message` and `evidence`) or `retract` (`message` says why it no longer matters). A run needs the matching permission. |
| `notifications.send` | `{ personId, text?, html?, subject?, link?, idempotencyKey?, channels?, type?, key?, sourceItemId?, quote?, matchedIdentityId? }` | Message one active teammate. Draft resolves verified recipients and adds attribution. Give text, HTML, or both. Email subjects receive `Draft:` once. Returns `notificationId` and per-channel results. `type` is `message` (default), `todo` (needs `sourceItemId` and `quote`) or `question`: a card with an answer box, keyed by `key`. Asking again with an open key adds no card and returns `alreadyOpen`. |
| `notifications.status` | `{ notificationId }` | Check delivery. Email `sent` means provider acceptance; `delivered` means the recipient's mail server accepted it. Reading status does not resend. Returns saved status with `refreshed: false` when the latest status is unavailable. Access is limited to the caller's sent and received messages, messages sent by the calling run, and shared messages. |

`notifications.send` reuses saved channel results for the same idempotency key and content, sending only channels without a delivery record. Recorded failures are not retried by repeating the call. Reusing a key with different content or a different recipient is refused. Run callers remain subject to their recipient and per-run send limits.

Every response is logged in the workspace history with its `message`, so `activity.list` shows what was said at that moment. Everything about a question is shared with the workspace.

## Connect Claude Code

Register Draft as a remote HTTP MCP server:

~~~bash
claude mcp add --transport http draft https://api.draftai.us/mcp
~~~

Start or restart a Claude Code session. When Claude Code connects for the first time, follow Draft's browser sign-in and consent flow. You can check the connection with `claude mcp list`.

## Connect Codex

Add Draft to the Codex MCP configuration at `~/.codex/config.toml`:

~~~toml
[mcp_servers.draft]
url = "https://api.draftai.us/mcp"
~~~

Start or restart Codex and complete the browser sign-in and consent flow when prompted by the MCP client.

## Use the CLI instead

The CLI reaches the same company brain through authenticated API calls. It is useful for scripts, setup, project instructions, and explicit reads:

~~~bash
curl -fsSL https://raw.githubusercontent.com/idodekerobo/draft/main/scripts/install-cli.sh | bash
draft auth login
draft context read --all
draft skills list
~~~

List app sessions and captured source evidence separately:

~~~bash
draft sessions list --provider codex
draft sources list --type coding_session
draft sources search "database migration" --type coding_session
draft sources read <source_item_id> --representation transcript
~~~

Session listing and reading are user-scoped MCP tools. Source list/search/read are available to signed-in users and, subject to run permissions, agent runs. Capture setup remains an explicit CLI operation because it installs a local repository hook; there is no MCP capture-write tool.

To make Draft discoverable from a project instruction file:

~~~bash
draft add claude-code --dir /path/to/project
draft add codex --dir /path/to/project
~~~

`draft add` writes a small managed block to `CLAUDE.md` or `AGENTS.md`; it does not copy the company brain into the repository. Use `draft sources capture enable claude-code --dir ...` separately when the repository should capture completed Claude Code sessions.

## Self-hosted deployments

Use the same `/mcp` path on the API base URL for a self-hosted deployment:

~~~text
https://api.example.com/mcp
~~~

The deployment must have its Better Auth MCP/OAuth configuration enabled, and the agent, CLI, web app, and desktop app should all point to the same Draft deployment. Configure the CLI with `DRAFT_API_BASE_URL`, `DRAFT_APP_URL`, `DRAFT_SUPABASE_URL`, and `DRAFT_SUPABASE_PUBLISHABLE_KEY` as described in the [CLI reference](./cli.md#configuration).

## See also

- [Connect Draft to your agent](./connect-draft-to-your-agent.md)
- [CLI reference](./cli.md)

Routines can create, edit and comment on files in synced Google Drive folders with `canEditDrive: true`. A new routine that a person creates defaults to this access when its owner has Google Drive connected (a routine an agent run creates stays off unless it sets the field); set `canEditDrive: false` to turn it off. Writes use the owner’s Google login.

Routines can use the owner's Google Calendar with `canUseCalendar: true`. The routine then lists, searches and reads events on the owner's calendars, and creates (up to 10 per run), edits (20) and deletes (10) events, all with the owner's Google login. Turning it on is refused with `calendar_not_connected` until the owner connects Google. A routine never emails guests: `emailGuests: true` is refused, though guests still see changes on their own calendars. A routine cannot use `scope: "following"` on an event that has guests, because it resets their answers. A new routine that a person creates turns on Calendar, Drive and Gmail when its owner has each connected (a routine an agent run creates stays off unless it sets the field). Set the field to `false` to turn one off. A routine an agent run creates cannot be given more access than that run has.
