import type { AgentRunKind, AgentRunStatus } from "draft-core/run-spec";
import type { RunUsage } from "draft-core/run-usage";
import type {
  AgentSessionSummaryStatus,
  ConnectionProvider,
  ContextVersionCreationReason,
  CredentialProvider,
  CredentialStatus,
  ErrorOperation,
  InviteStatus,
  OrganizationStatus,
  ScheduleKind,
  ScheduledTaskType,
  ConnectionStatus,
  SourceItemLifecycleStatus,
  SourceItemType,
  SourceItemVisibility,
  SynthesisRunOutcome,
  SynthesisRunTriggerType,
  TeamStatus,
  UserOrgRole,
  UserStatus,
  WorkspaceAccessMode,
  WorkspaceEventType,
  WorkspaceStatus,
} from "./enums";

export interface InviteRow {
  id: string;
  organization_id: string;
  team_id: string;
  token: string;
  status: InviteStatus;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface OrganizationRow {
  id: string;
  slug: string;
  name: string;
  status: OrganizationStatus;
  created_at: string;
  updated_at: string;
}

export interface TeamRow {
  id: string;
  organization_id: string;
  slug: string;
  name: string;
  status: TeamStatus;
  created_at: string;
  updated_at: string;
}

export interface UserRow {
  id: string;
  email: string;
  display_name: string | null;
  organization_id: string | null;
  primary_team_id: string | null;
  organization_role: UserOrgRole;
  status: UserStatus;
  last_seen_at: string | null;
  onboarding_completed_at: string | null;
  get_started: Record<string, string>;
  analytics_consent: boolean | null;
  analytics_consent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceRow {
  id: string;
  organization_id: string;
  team_id: string;
  slug: string;
  name: string;
  status: WorkspaceStatus;
  access_mode: WorkspaceAccessMode;
  timezone: string;
  current_context_version_id: string | null;
  inference_credential_id: string | null;
  default_model_provider: string;
  runs_enabled: boolean;
  max_runs_per_day: number | null;
  max_cost_usd_per_day: string | null;
  created_at: string;
  updated_at: string;
}

// `encrypted_payload` is deliberately omitted -- only the service role can select it
// this row type may run against the user/publishable client
export interface CredentialRow {
  id: string;
  workspace_id: string;
  provider: CredentialProvider;
  label: string | null;
  encryption_key_version: string;
  status: CredentialStatus;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConnectionRow {
  id: string;
  workspace_id: string;
  provider: ConnectionProvider;
  connection_key: string;
  display_name: string | null;
  external_account_id: string | null;
  status: ConnectionStatus;
  credential_id: string | null;
  config_json: Record<string, unknown>;
  cursor_json: Record<string, unknown>;
  connected_by_user_id: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SourceItemRow {
  id: string;
  workspace_id: string;
  connection_id: string;
  item_type: SourceItemType;
  external_id: string;
  external_version: string;
  lifecycle_status: SourceItemLifecycleStatus;
  representation_kind: "summary" | "source" | "mixed" | "unknown";
  occurred_at: string;
  source_time_start: string | null;
  source_time_end: string | null;
  received_at: string;
  normalized_at: string | null;
  content_markdown: string | null;
  content_hash: string | null;
  metadata_json: Record<string, unknown>;
  sanitized_raw_json: unknown | null;
  supersedes_source_item_id: string | null;
  captured_session_id: string | null;
  visibility: SourceItemVisibility;
  owner_user_id: string | null;
  created_at: string;
  updated_at: string;
}

// Append-only: no updated_at.
export interface WorkspaceContextVersionRow {
  id: string;
  workspace_id: string;
  version_number: number;
  previous_version_id: string | null;
  documents_json: Record<string, { content: string; sha256: string }>;
  content_hash: string;
  creation_reason: ContextVersionCreationReason;
  restored_from_version_id: string | null;
  agent_run_id: string | null;
  summary: string;
  created_at: string;
}

export interface SkillRow {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, unknown> | null;
  allowed_tools: string | null;
  content: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
  removed_at: string | null;
}

export interface ScheduledTaskRow {
  id: string;
  workspace_id: string;
  connection_id: string | null;
  task_type: ScheduledTaskType;
  task_key: string;
  schedule_kind: ScheduleKind;
  cron_expression: string | null;
  interval_seconds: number | null;
  timezone: string;
  enabled: boolean;
  config_json: Record<string, unknown>;
  next_due_at: string | null;
  deleted_at: string | null;
  last_enqueued_at: string | null;
  claimed_occurrence_at: string | null;
  run_at: string | null;
  fired_at: string | null;
  created_via: "app" | "web_app" | "desktop_app" | "cli" | "mcp" | "run" | "system";
  created_by_run_id: string | null;
  trigger_depth: number;
  visibility: "private" | "shared";
  created_at: string;
  updated_at: string;
  updated_by_user_id: string | null;
  created_by_user_id: string | null;
}

// Immutable feed row: no updated_at.
export interface WorkspaceEventRow {
  id: string;
  workspace_id: string;
  sequence_number: number;
  event_type: WorkspaceEventType;
  agent_run_id: string | null;
  connection_id: string | null;
  context_version_id: string | null;
  summary: string;
  payload_json: Record<string, unknown>;
  occurred_at: string;
  created_at: string;
}

export interface SessionContributorRow {
  id: string;
  workspace_id: string;
  git_email: string;
  git_display_name: string | null;
  claimed_user_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

// Carries exactly one of user_id / contributor_id (XOR, not OR).
export interface CapturedSessionRow {
  id: string;
  workspace_id: string;
  provider: string;
  user_id: string | null;
  contributor_id: string | null;
  external_session_id: string;
  project: string | null;
  cwd: string | null;
  started_at: string;
  ended_at: string | null;
  status: string;
  transcript_revision: number;
  summary_status: AgentSessionSummaryStatus;
  summary_attempts: number;
  summary_lease_until: string | null;
  summary_last_error: string | null;
  summary_agent_run_id: string | null;
  created_at: string;
  updated_at: string;
}

// Immutable feed row: no updated_at.
export interface CapturedSessionMessageRow {
  id: string;
  captured_session_id: string;
  workspace_id: string;
  seq: number;
  role: string;
  content: string;
  created_at: string;
}

// Dumb append-only log row: no updated_at, no status.
export interface ErrorRow {
  id: string;
  workspace_id: string;
  connection_id: string | null;
  scheduled_task_id: string | null;
  agent_run_id: string | null;
  session_id: string | null;
  operation: ErrorOperation;
  message: string;
  detail_json: Record<string, unknown>;
  stack_trace: string | null;
  created_at: string;
}

export type SessionStatus = "starting" | "live" | "host_offline" | "sleeping" | "ended";
export type { SessionEventKind } from "draft-core/live-sessions";
import type { SessionEventKind } from "draft-core/live-sessions";

export interface SessionRow {
  deleted_at?: string | null;
  start_request?: { fingerprint: string; first_input_id: string } | null;
  waking?: boolean;
  wake_run_id?: string | null;
  /** When the current start attempt began: the insert, or the latest wake claim. */
  attempt_started_at?: string;
  resume_request_id?: string | null;
  last_failure?: import("draft-core/session-failure").SessionFailure | null;
  id: string;
  workspace_id: string;
  owner_user_id: string;
  /** The owner's Home session. Only the owner may see or touch it. */
  is_home?: boolean;
  session_type: "interactive" | "routine";
  harness: string;
  model: string | null;
  reasoning_effort: string | null;
  native_session_id: string | null;
  previous_session_id: string | null;
  title: string | null;
  folder_name: string | null;
  git_remote: string | null;
  status: SessionStatus;
  started_at: string;
  ended_at: string | null;
  end_reason: string | null;
  last_event_at: string | null;
  last_seen: string;
  last_seq: number;
  /** Goes up on every update. A pushed session change applies only if its revision is newer. */
  revision: number;
  last_turn_settled_seq: number;
  open_approval_count: number;
  host_id: string;
  host_name: string | null;
  harness_version: string | null;
  raw_storage_path: string | null;
  raw_uploaded_at: string | null;
  scheduled_task_id: string | null;
  idempotency_key: string | null;
  concurrency_key: string | null;
  permission_mode: string | null;
  approval_mode: string | null;
  execution_target: "host" | "sandbox" | "backend";
  adapter_id: string;
  sandbox_volume: unknown | null;
  /** When the reconcile sweep removed the machine of this ended session and kept its volume. */
  sandbox_machine_released_at?: string | null;
  /** When the owner last resumed this session after it ended. */
  resumed_at?: string | null;
  /** The provider snapshot of the disk, saved at expiry so the session can still be resumed. */
  sandbox_snapshot?: unknown | null;
  /** Held while an expiry or a restore changes the disk. */
  sandbox_op_id?: string | null;
  sandbox_op_at?: string | null;
  seed: unknown | null;
  /** The session whose agent started this one for its owner. */
  parent_session_id?: string | null;
  team_name?: string | null;
  /** The Workspace Cloud Environment its start named. */
  cloud_environment_id?: string | null;
  requested_by_run_id?: string | null;
  /** 'session_control' for a session another session's agent started. */
  started_via?: string | null;
}

export interface SessionEventRow {
  session_id: string;
  workspace_id: string;
  seq: number;
  source_id: string;
  kind: SessionEventKind;
  payload: Record<string, unknown>;
  created_at: string;
}

export type SessionInputKind = "message" | "permission_decision" | "stop" | "end" | "set_mode";
export type SessionInputState = "queued" | "delivering" | "consumed" | "failed" | "uncertain" | "cancelled";

export interface SessionInputRow {
  id: string;
  session_id: string;
  workspace_id: string;
  author_user_id: string;
  author_name: string;
  kind: SessionInputKind;
  payload: Record<string, unknown>;
  state: SessionInputState;
  reason: string | null;
  consumed_seq: number | null;
  request_id?: string | null;
  dismissed_at: string | null;
  /** Goes up on every update. A pushed input applies only if its revision is newer. */
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface SessionAttachmentRow {
  id: string;
  session_id: string;
  workspace_id: string;
  uploader_user_id: string;
  input_id: string | null;
  name: string;
  mime: string | null;
  size_bytes: number;
  storage_path: string;
  status: "pending" | "ready";
  created_at: string;
}

export type SessionWatchStatus = "active" | "delivered" | "cancelled";

export interface SessionWatchRow {
  id: string;
  workspace_id: string;
  watcher_session_id: string;
  target_session_id: string;
  target_input_id: string;
  status: SessionWatchStatus;
  result: Record<string, unknown> | null;
  delivered_input_id: string | null;
  created_by_run_id: string | null;
  created_at: string;
  settled_at: string | null;
}

export interface AgentRunRow {
  id: string;
  workspace_id: string;
  kind: AgentRunKind;
  trigger: unknown;
  on_behalf_of_user_id: string | null;
  execution: unknown;
  toolset: unknown;
  computer: unknown;
  continuation: unknown;
  harness: string;
  model: string | null;
  reasoning_effort: string | null;
  instructions: string;
  base_context_version_id: string;
  permissions: unknown[];
  output: unknown;
  status: AgentRunStatus;
  attempt: number;
  retry_of_run_id: string | null;
  idempotency_key: string;
  prompt_version: string | null;
  session_id: string | null;
  sandbox_machine_id: string | null;
  summary: string | null;
  failure_code: string | null;
  failure_detail: string | null;
  outcome: SynthesisRunOutcome | null;
  result_hash: string | null;
  needs_input_json: unknown[] | null;
  needs_input_resolution: string | null;
  needs_input_resolved_at: string | null;
  needs_input_resolved_by: string | null;
  transcript_json: unknown[] | null;
  usage_json: RunUsage | null;
  parent_run_id: string | null;
  step_key: string | null;
  result_json: unknown | null;
  step_item: { key: string; type: string; [field: string]: unknown } | null;
  scheduled_task_id: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

// Immutable membership row: no updated_at.
export interface AgentRunSourceItemRow {
  workspace_id: string;
  agent_run_id: string;
  source_item_id: string;
  position: number;
  source_item_version: string;
  content_hash: string;
  created_at: string;
}

// Immutable audit row: no updated_at.
export interface AgentRunToolCallRow {
  id: string;
  workspace_id: string;
  agent_run_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  status: "ok" | "denied" | "invalid" | "conflict" | "error";
  result_summary: string | null;
  error_code: string | null;
  duration_ms: number | null;
  created_at: string;
}

export interface AgentRunInputRequestRow {
  id: string;
  workspace_id: string;
  agent_run_id: string;
  tool_call_id: string | null;
  question: string;
  options: unknown[] | null;
  status: "open" | "answered" | "dismissed";
  answer: string | null;
  answered_by: string | null;
  answered_at: string | null;
  created_at: string;
}

export type PersonStatus = "pending" | "active" | "rejected";
export type PersonAffiliation = "member" | "external";
export type PersonCreatedBy = "connection" | "agent" | "user";

export interface PeopleRow {
  id: string;
  workspace_id: string;
  display_name: string;
  user_id: string | null;
  status: PersonStatus;
  affiliation: PersonAffiliation;
  notify_channels: string[];
  created_by: PersonCreatedBy;
  /** The actor when an agent added the person. */
  created_by_run_id: string | null;
  /** The actor when a person added them. Null for an agent or a connection. */
  created_by_user_id: string | null;
  /** The user whose permissions the agent used. Null unless an agent added the person. */
  on_behalf_of_user_id: string | null;
  evidence: { sourceItemId?: string; quote?: string; rejectionReason?: string; decidedByRunId?: string };
  decided_by_user_id: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export type PersonIdentityProvider = "email" | "slack" | "linear" | "github" | "whatsapp";
export type PersonIdentityStatus = "confirmed" | "from_connection" | "inferred";

export interface PersonIdentityRow {
  id: string;
  workspace_id: string;
  person_id: string;
  provider: PersonIdentityProvider;
  external_id: string;
  handle: string | null;
  status: PersonIdentityStatus;
  connection_id: string | null;
  evidence: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}
