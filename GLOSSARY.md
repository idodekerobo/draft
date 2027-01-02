# Glossary

One word, one meaning. If a name in code or the database disagrees with this file, the name is wrong.
When you add a concept, add it here first.

## Work and where it runs

- **Session**: a live conversation that people see and can join. Table `sessions`. A session has events, inputs
  and contributors. A local session runs on a person's computer; a cloud session runs in a Draft sandbox.
  Not: a captured session, a Claude native session ID (`native_session_id`), a CLI sign-in.
- **Delegated session**: a session another session's agent started for its owner, such as one Home or a cloud session
  starts with `sessions.start`. It records its parent (`sessions.parent_session_id`), has a name that is unique among
  its parent's children (`sessions.agent_name`), and is visible to the team like any session. Always a Claude cloud
  session today. Not: a routine run, a session a person started, or a sub-agent inside a session.
- **Watch**: a saved request by one session to be told when another session's reply to one message is done. Table
  `session_watches`. It fires once, when that turn ends, and the result arrives as a queued message labelled "Draft".
  Only Home and cloud sessions can hold one. Not: a Needs you row, presence ("who is watching"), or a routine trigger.
- **Turn settled**: the session event that marks the end of an agent turn and names the message inputs that turn
  answered (`session_events.kind = 'turn_settled'`, payload `inputIds`). The host or Home writes it, and it is what a
  watch waits for. Not: an agent run ending, or a session going to sleep.
- **Seen through**: the latest finished-turn seq of a session that a person has seen. Table `session_viewer_state`
  (`seen_through_seq`). Not: the read-through sequence of a session view, or input consumption (`consumed_seq`).
- **Unread session**: a session that a person marked unread (`session_viewer_state.marked_unread`), or whose latest
  finished turn (`sessions.last_turn_settled_seq`) is past their seen-through seq. The second rule applies to their
  own sessions and to sessions they opened at least once.
- **Captured session**: a coding session ingested from someone's own machine, with summary state. Table `captured_sessions`.
  Draft did not start it.
- **Run**: one agent process that Draft starts with one fixed spec (`AgentRunSpec`). Table `agent_runs`. A cloud session
  makes a new run each time it wakes. A routine session has exactly one run.
- **Routine**: a scheduled job a person sees and manages. One `scheduled_tasks` row. An agent routine starts runs;
  built-in routines (for example "Update company context") run Draft jobs.
- **Routine step**: one stage in a routine's ordered step list. A step starts one or more step runs, either once or
  once per item it fans out over. Code: `RoutineStep`; UI: "step". Not: a tool call or a turn.
- **Step run**: a run started by a routine step. `agent_runs.parent_run_id` points to the run of the routine that
  started it.
- **Start reason**: why a run started: `schedule`, `event` or `manual`. Stored `agent_runs.trigger.type` values
  `cron` and `system` mean a schedule start and a system start; they are not rewritten.
- **Runtime**: what a person picks when starting a session: "This computer" (`local`) or "Draft Cloud" (`cloud`).
  Derived from the execution target (`runtimeOfTarget`); not stored on runs or sessions.
- **Execution target**: where Draft sends a run to execute: `host` (an already-registered, running host such as the
  desktop host), `sandbox` (Draft starts a sandbox, which runs its own host) or `backend` (Draft's backend runs the agent
  loop itself). `AgentRunSpec.execution.target`; a session's target type is `sessions.execution_target`. Not a machine.
- **Computer policy**: which computer a run's file and command tools may act on, and under what limits: `host_computer`,
  `sandbox` or `none`. Separate from where the agent loop runs. `AgentRunSpec.computer`.
- **Continuation**: the reference a run resumes earlier agent state from: a native session ID or a durable conversation.
  Omitted on a fresh launch. `AgentRunSpec.continuation`.
- **Sleeping**: a cloud session's status (`sessions.status`) while no run is in progress. A new run wakes it.
- **Host**: the process that drives a session's harness and relays its events. The desktop host runs on a person's
  computer; the sandbox host runs in a cloud machine. Column `sessions.host_id`. A `host` execution target sends a run to
  an already-registered host.
- **Machine**: one computer or VM. A host runs on a machine. Fly VM IDs are `sandbox_machine_id`.
- **Sandbox**: an isolated cloud machine Draft starts through a `SandboxProvider`. It may have a volume.
- **Seed**: what a cloud session's workspace starts from. A GitHub repository (`repo`, cloned), a folder snapshot
  (`snapshot`, a `tar.gz` in the `session-seeds` bucket that the person packed from their folder), or nothing
  (`routine_run`, an empty git repository for a chat that continues a finished routine run). Column `sessions.seed`.
  Not a run's context or a routine's input.
- **Continue in chat**: a new cloud session started from a finished routine run. Its first message names the run, and
  the agent reads the run's history with `routines.runs`. The routine run keeps its own session.
- **Session file**: the harness's own transcript file for one run (Claude's `.jsonl` under `~/.claude/projects/`, a
  Codex rollout). A routine run uploads it, gzipped, to the session's raw folder (`sessions.raw_storage_path`).
- **Workspace Cloud Environment**: the one setup of the sandboxes that work for a workspace (cloud sessions, Home's
  computer, routine runs): a setup script, allowed hosts (`host:port`) and secrets that become env vars. Any member
  changes it; an agent in a sandbox changes the script and hosts, never secrets. Tables `workspace_cloud_environments`,
  `workspace_cloud_secrets` and `workspace_cloud_environment_changes`; `backend/src/cloud-environments/`. Short form
  "cloud environment", never "environment". Not: a Dev Environment, a Dockerfile, or a credential (a provider login in
  `credentials`).
- **Dev Environment**: staging or production, the Supabase project and deploy Draft's own code runs against. Only that.

## Agents

- **Harness**: an agent program that does the work: Claude Code, Codex, later Pi or OpenCode. `HarnessId`.
  Harness definitions and their adapters live in `core/src/harnesses/<id>/`.
- **Adapter**: one way Draft runs a harness, such as `claude-terminal`, `codex-app-server`, `claude-print` or
  `codex-exec`. It names its supported targets, its capabilities, how its output becomes events, and the built-in tools
  it knows. `AdapterId`; `AdapterDefinition` in `core/src/harnesses/adapters.ts`.
- **Embedded agent**: an agent whose loop runs inside Draft's backend (execution target `backend`), such as Home's. Its
  crash-resume state is in `embedded_agent_records`, `embedded_agent_documents` and `embedded_agent_state`; its transcript
  is ordinary session events. "Draft agent" is a display label only. `EmbeddedAgentAdapter` in `backend/src/draft-agent/`.
- **Metaharness**: Draft's backend layer that starts, runs and governs any harness: runs, the tool gateway, context,
  sandbox launch. `backend/src/metaharness/`.
- **Driver**: the per-session object an adapter uses on a host to drive a running harness (`HarnessDriver`). Used by the
  desktop host and the sandbox host.
  Drivers live in `core/src/host/drivers/`.
- **Runner**: the one-shot program inside a routine sandbox (`backend/src/sandbox/runner.ts`). Not a CLI binary.
- **Toolset**: what Draft gives a run (`AgentRunToolset`). Cloud: an allow-list of built-in tools plus MCP servers, skills
  and instructions. Local: only Draft's additions; the person's own tools stay on.
- **Built-in tool**: a tool a harness ships with, such as Claude Code's `Edit` or `Bash`, as opposed to Draft's tools.
  Code calls them native tools. A routine picks its own (`builtInTools`); reading tools are always on.
- **Agent client**: an AI tool installed on a person's computer that Draft can connect to (Claude Code, Codex, Cursor).

## Who and on whose authority

- **User**: a login account. Table `users`.
- **Person**: a contact record for a teammate. Table `people`. A person may or may not be a user.
- **Owner**: the user who created a row (`owner_user_id`). Ownership decides who may delete it, not what it may read.
- **Caller**: who calls a tool (`ToolCaller`).
- **Origin**: where a call comes from: a signed-in user calling directly (origin kind `person`, holding a `users` id),
  or a run (by kind: interactive, routine, synthesis, summarization).
  A cloud session calls as an interactive run.
- **On behalf of**: whose private data a call or run may use (`onBehalfOf`). Null means the workspace's shared data only.
- **Workspace**: a team's shared space and tenant boundary. The UI says "team".

## Data

- **Connection**: the user-facing word for a provider a person can connect; the linked account is stored in table `connections`.
- **Room webhook**: a secret address that lets an outside server post into one channel. Table `room_webhooks`. Not a
  provider webhook, which brings in source items.
- **Reaction**: an emoji a person or their agent adds to a room message. Stored on the message. It sends no push
  notification and does not mark the room unread.
- **Source item**: one piece of ingested content (a meeting, a message, a captured session). Table `source_items`.
- **Synced Google Drive folder**: a Google Drive folder or shared drive a person chose; Draft syncs every native
  file in it into company context. One per folder per workspace; the connection that added it owns it. Table
  `synced_google_drive_folders`.
- **Google Calendar**: a person's own Google calendars, connected with the same Google sign-in as Gmail and Google
  Drive. Private to the person. Draft stores no calendar data: the agent reads and changes events live, only when asked.
  Provider `google_calendar` (CLI `google-calendar`).
- **Calendar event**: one entry on a Google Calendar. It may be one of a repeating series.
- **Event scope**: which events an edit or delete touches: `this` (one occurrence), `series` (all of them) or
  `following` (this one and every later one).
- **Context**: the company brain: synthesized documents by dimension, versioned in `workspace_context_versions`.
- **Synthesis**: the run that updates context. UI: "Context update".
- **Capture (synthesis)**: the synthesis step that reads new source items in batches and returns memory entries with
  source citations. It writes nothing itself.
- **Reconcile (synthesis)**: the synthesis step that checks one stable context document against new evidence and
  rewrites it when the evidence supports a change.
- **Organize (synthesis)**: the last synthesis step. It merges capture output into memory, merges duplicate documents,
  and sends conflicts to `needs_input`. "Organizer" names only the agent that runs it.
- **Stable context**: every context dimension except memory; the current-state business map.
- **Context log**: one append-only row for each document changed in a context version: who changed it, why, and what was removed and added, kept in full. Table `context_log`.
- **Summarization**: the run that summarizes captured sessions. UI: "Session summaries".
- **Skill**: a saved company procedure. Table `skills`.
- **Workspace event**: one immutable, ordered item in a workspace's history of what happened, such as source items
  added, memory updated, a notification acted on (done, not mine, undo, reassign), a question answered, settled or
  retracted, or an identity changed. Table
  `workspace_events`, ordered by `sequence_number`. Each has a visibility (`shared` or `private`); a private event is
  readable only by its audience person. A record of what happened, never the current state (that stays on its own
  table, such as `notifications.state`). Not an Event (`session_events`), a Notification, or an inbox event
  (`agent_event_inbox`).

## Session traffic

- **Input**: something sent to a session that the agent has not taken yet: a message or a control (`session_inputs`).
- **Event**: one item in a session's feed (`session_events`). Not a Workspace event (`workspace_events`) or an
  inbox event that can start a routine (`agent_event_inbox`).
  Not a person's inbox either, which is a code folder: `backend/src/notify/inbox/` holds what a person sees and acts on, the
  Needs you list (`needs-you.ts`), their notifications (`notifications.ts`) and the question reads that agents also use
  (`questions.ts`). It sits beside `outbound/` (delivery and
  channels) and `senders/` (agent and product messages) in `backend/src/notify/`.
- **Signal**: a small Realtime message on a `signals:` topic that tells apps a session or workspace changed. It may carry
  the changed data, with its `seq` or revision. An app that misses one catches up from its cursor. Not presence, and not
  live text.
- **Revision**: a counter on a session or input row that goes up on every change (`sessions.revision`,
  `session_inputs.revision`). An app applies a pushed change only if its revision is newer than the one it holds. Not
  `seq`, which orders events.
- **Approval**: a person allowing or denying a tool call the agent asked for. Not the Codex approval *mode* setting.
- **Attachment**: a file a person adds to a message in a session or in Home. It is stored in the `session-attachments`
  bucket with a row in `session_attachments`, and the host writes a local copy for the harness. Not a Slack attachment
  (`slack-attachments`).

- **Root conversation**: session events without a subagent identity, shown in the main session timeline.
- **Subagent**: an agent transcript identified by `payload.agent_id` within one session; its display name is not its identity.
- **Session view**: a scoped transcript page with supporting events and optional current state. Read-through sequence records how far a filtered read has examined the session, independently of displayed events.

## Home and notifications

- **Home**: the first screen after sign-in. It shows what needs a person, and Draft's thread, where a person tells the agent
  what to do.
- **Notification**: something Draft tells a person, in the app, by email or in Slack. Some need a response. Created with
  `notifications.send`. Table `notifications`. Not an Event, an Approval, or an inbox event (`agent_event_inbox`).
- **Question**: a notification that asks a person for an answer.
- **Response**: a change made with `notifications.respond`. The recipient answers, marks done, says not mine or undoes.
  An agent run settles or retracts.
- **Settle**: an agent run answers an open question from sources. Not Turn settled.
- **Retract**: Draft closes a notification that no longer needs the person.
- **Digest**: a batched email of notifications, on a schedule the person sets.
- **Delivery**: one attempt to send a notification on one channel (Slack or email), with its status. Table
  `notification_deliveries`. One notification can have several deliveries. Not a Digest.
- **Push notification**: an alert on a phone or desktop, such as for a room message. It is not a `notifications` row.
- **Device**: an iPhone registered to receive push notifications. Table `devices`.
