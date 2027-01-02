// Authoritative source for status/role/mode values; DB CHECK is a backstop.

export type OrganizationStatus = "active" | "suspended" | "archived";

export type TeamStatus = "active" | "archived";

export type UserOrgRole = "owner" | "admin" | "member";

export type UserStatus = "invited" | "active" | "disabled";

export type InviteStatus = "active" | "revoked" | "expired";

export type WorkspaceStatus = "active" | "archived";

export type WorkspaceAccessMode = "team_default" | "restricted";

// No DB CHECK constraint backs this one (see db/schemas/credentials.sql) --
// this type is the only source of truth for allowed values.
// "claude_session_ingest" is the legacy (pre Plan-0049) workspace-scoped
// ingest provider -- kept only so old rows still type-check. New code mints
// "agent_session_ingest" (project + provider scoped) exclusively.
export type CredentialProvider =
  | "fireflies"
  | "slack"
  | "granola"
  | "linear"
  | "github"
  | "google"
  | "claude_code"
  | "claude_session_ingest"
  | "agent_session_ingest"
  | "codex_chatgpt_auth"
  | "mcp";

export type CredentialStatus = "active" | "revoked" | "expired";

// Providers an agent_session_ingest credential may submit sessions under --
// these are the literal `source` query-param values sessions-ingest.ts
// compares against, not display names.
export type AgentSessionProvider = "claude-code-session" | "codex-session";

export type ConnectionProvider =
  | "fireflies"
  | "slack"
  | "granola"
  | "linear"
  | "github"
  | "gmail"
  | "google_drive"
  | "google_calendar"
  | "claude_session"
  | "codex_session"
  | "manual_upload"
  | "mcp"
  /** Internal: owns the source items made from rooms. */
  | "draft";

export type ConnectionStatus =
  | "pending"
  | "active"
  | "degraded"
  | "revoked"
  | "error";

export type SourceItemType =
  | "meeting_transcript"
  | "meeting_notes"
  | "message"
  | "coding_session"
  | "document"
  | "provider_event";

export type SourceItemLifecycleStatus =
  | "received"
  | "normalized"
  | "active"
  | "superseded"
  | "deleted"
  | "quarantined";

// 'private' scopes a direct read (sessions.ts/sessions-search.ts) to the
// item's owner_user_id; synthesis deliberately
// ignores this column.
export type SourceItemVisibility = "private" | "shared";

export type ContextVersionCreationReason =
  | "seed"
  | "synthesis"
  | "manual_edit"
  | "restore"
  | "memory_provision"
  | "agent_write";

export type ScheduledTaskType =
  | "ingest_source"
  | "synthesize_workspace"
  | "rebuild_projection"
  | "summarize_sessions"
  | "slack_backfill"
  | "agent_routine";

export type ScheduleKind = "cron" | "interval" | "once";

export type SynthesisRunTriggerType =
  | "schedule"
  | "source_threshold"
  | "manual"
  | "retry"
  | "stale_requeue"
  | "seed_test";

export type SynthesisRunOutcome = "changed" | "no_change" | "failure" | "stale";

export type WorkspaceEventType =
  | "source_items_added"
  | "context_updated"
  | "no_change"
  | "needs_input"
  | "input_resolved"
  | "source_delayed"
  | "context_restored"
  | "manual_edit"
  | "notification_done"
  | "notification_not_mine"
  | "notification_undone"
  | "run_result"
  | "notification_sent"
  | "question_asked"
  | "question_settled"
  | "question_retracted"
  | "question_answered"
  | "routine_created"
  | "routine_updated"
  | "routine_deleted"
  | "person_created"
  | "person_approved"
  | "person_rejected"
  | "person_updated"
  | "skill_added"
  | "cloud_environment_changed"
  | "skill_updated"
  | "skill_deleted"
  | "connection_requested"
  | "connection_channels_joined"
  | "connection_channels_left"
  | "connection_disconnected"
  | "connection_message_posted"
  | "file_created"
  | "file_edited"
  | "file_commented"
  | "room_message_posted";

export type WorkspaceEventVisibility = "shared" | "private";

/**
 * Who acted. "agent": agent_run_id is the run and the person is who it acted for (null when it acted for no one).
 * "system": ingestion and schedulers.
 */
export type WorkspaceEventActorKind = "person" | "agent" | "system";

export type AgentSessionSummaryStatus =
  | "pending"
  | "leased"
  | "ok"
  | "failed"
  | "skipped";

export type ErrorOperation =
  | "ingestion"
  | "scheduling"
  | "queue"
  | "execution"
  | "validation"
  | "commit"
  | "projection"
  | "auth"
  | "read"
  | "session"
  | "audit"
  | "delivery";
