create table sessions (
  id                 uuid primary key default gen_random_uuid(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  owner_user_id      uuid not null references users(id) on delete cascade,
  session_type       text not null default 'interactive'
                       check (session_type in ('interactive', 'routine')),
  harness            text not null default 'claude',
  model              text,
  -- Plain text such as 'low' or 'xhigh'; null means the harness's own setting. Allowed values depend on the model (core/src/harnesses).
  reasoning_effort   text,
  native_session_id  text,
  start_request      jsonb,
  -- True only while a wake is starting; the sessions_clear_waking trigger clears it on any other status.
  waking            boolean not null default false,
  wake_run_id       uuid,
  -- When the current start attempt began: the insert, or the latest wake claim. Stuck-start recovery times from it.
  attempt_started_at timestamptz not null default now(),
  previous_session_id uuid references sessions(id) on delete set null,
  title              text,
  folder_name        text,
  git_remote         text,
  -- sleeping: a cloud session with no run in progress. A new run wakes it.
  status             text not null default 'starting'
                       check (status in ('starting', 'live', 'host_offline', 'sleeping', 'ended')),
  started_at         timestamptz not null default now(),
  ended_at           timestamptz,
  end_reason         text,
  resume_request_id  uuid,
  last_failure       jsonb,
  last_event_at      timestamptz,
  last_seen          timestamptz not null default now(),
  last_seq           bigint not null default 0,
  -- Goes up on every update (see db/functions/bump_revision.sql). An app applies a pushed session change only if its revision is newer.
  revision           bigint not null default 0,
  -- Seq of the latest turn_settled event: the marker for unread sessions (session_viewer_state). 0 before the first finished turn.
  last_turn_settled_seq bigint not null default 0,
  open_approval_count integer not null default 0,
  host_id            text not null,
  host_name          text,
  harness_version    text,
  -- Claude: default, acceptEdits, plan, auto (and launch-only bypassPermissions, dontAsk). Codex: default, plan.
  permission_mode    text
                       check (permission_mode in ('default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions', 'dontAsk')),
  -- Codex only.
  approval_mode      text
                       check (approval_mode in ('ask-for-approval', 'approve-for-me', 'full-access')),
  -- Where the session runs: host (an already-registered host, "This computer"), sandbox (a Draft sandbox, "Draft Cloud")
  -- or backend. Checked in code.
  execution_target   text not null,
  -- The adapter that runs the harness, such as 'claude-terminal' or 'codex-exec' (core/src/harnesses). Checked in code.
  adapter_id         text not null,
  -- Cloud only: the sandbox volume's provider reference, and the seed the sandbox starts from.
  sandbox_volume     jsonb,
  seed               jsonb,
  -- When the reconcile sweep removed the machine of this ended session and kept its volume. A revive clears it.
  sandbox_machine_released_at timestamptz,
  -- When the owner last resumed this session after it ended. The wake counts failed runs toward its limit only after it.
  resumed_at         timestamptz,
  -- The provider snapshot saved at expiry, { provider, id, region, sizeGb, createdAt, expiresAt }. Provider ids only.
  sandbox_snapshot   jsonb,
  -- Held while an expiry or a restore changes the disk. A lock older than 30 minutes is taken over. A failed expiry
  -- clears sandbox_op_id but keeps sandbox_op_at, and the sweep waits 6 hours before it tries that session again.
  sandbox_op_id      uuid,
  sandbox_op_at      timestamptz,
  raw_storage_path   text,
  raw_uploaded_at    timestamptz,
  -- The raw_uploaded_at last captured as a coding session (captured_sessions). A resumed session uploads again and is captured again.
  captured_through   timestamptz,
  -- Routine sessions only. idempotency_key is '<task>:<kind>:<agent_event id>', kind = timer, manual or an event name.
  scheduled_task_id  uuid,
  idempotency_key    text,
  -- Soft delete by the owner. A deleted session is ended too, and no viewer query returns it.
  deleted_at         timestamptz,
  -- Runs with the same key are serialized: one live run per (routine, key). Null for skipped runs.
  concurrency_key    text,
  -- A person's Home conversation. Only its owner reads it, its events and its inputs.
  is_home            boolean not null default false,
  -- The session whose agent started this one, for its owner. Null when a person started it.
  parent_session_id  uuid references sessions(id) on delete set null,
  -- The Draft run that asked for this session, when a run did. Counts toward that run's limit on starts.
  requested_by_run_id uuid references agent_runs(id) on delete set null,
  -- 'session_control' for every session another session's agent started (checked in code).
  started_via        text,
  -- A delegated session's name, unique among its parent's children. Session ids stay the unique handle.
  agent_name         text,
  -- The first 300 characters of the task a delegated session was started with, so peers can say what it is doing.
  task_summary       text,
  -- The team a delegated session joined under its parent. Null for a solo session: it has a lead but no teammates.
  team_name          text,
  -- The Workspace Cloud Environment the session's start named. Its variables and destinations are read again on each wake.
  cloud_environment_id uuid references workspace_cloud_environments(id),
  -- The scheduled retry of a sleeping session with a message waiting: when it may next try, and how many times it has tried.
  wake_retry_at      timestamptz,
  wake_retry_attempts integer not null default 0,

  unique (id, workspace_id),
  constraint sessions_scheduled_task_fkey
    foreign key (scheduled_task_id, workspace_id)
    references scheduled_tasks(id, workspace_id),
  constraint sessions_routine_link_check
    check ((session_type = 'routine') = (scheduled_task_id is not null))
);

create index sessions_workspace_started_idx on sessions (workspace_id, started_at desc);
create index sessions_unfinished_last_seen_idx on sessions (last_seen)
  where status in ('starting', 'live');

create unique index sessions_idempotency_key_idx on sessions (workspace_id, idempotency_key)
  where idempotency_key is not null;
create unique index sessions_one_home_per_owner_idx on sessions (workspace_id, owner_user_id)
  where is_home and ended_at is null;
create unique index sessions_one_live_per_key_idx on sessions (scheduled_task_id, concurrency_key)
  where concurrency_key is not null and status in ('starting', 'live', 'host_offline');
create index sessions_parent_idx on sessions (parent_session_id) where parent_session_id is not null;
create index sessions_wake_retry_idx on sessions (wake_retry_at nulls first)
  where status = 'sleeping' and execution_target = 'sandbox' and deleted_at is null;
create index sessions_started_via_idx on sessions (owner_user_id)
  where started_via = 'session_control' and status <> 'ended';
create unique index sessions_parent_name_idx on sessions (parent_session_id, agent_name)
  where parent_session_id is not null and agent_name is not null;
create index sessions_expiry_idx on sessions (coalesce(last_event_at, ended_at, started_at))
  where execution_target = 'sandbox' and sandbox_volume is not null and deleted_at is null and status in ('sleeping', 'ended');
create index sessions_scheduled_task_idx on sessions (scheduled_task_id, started_at desc)
  where scheduled_task_id is not null;

alter table sessions enable row level security;

create policy sessions_select on sessions
  for select to authenticated
  using (
    deleted_at is null
    and (not is_home or owner_user_id = auth.uid())
    and exists (
      select 1 from workspaces w
      where w.id = sessions.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
  );

grant select on table sessions to authenticated;
grant select, insert, update on table sessions to service_role;

-- Signals for changes a viewer can see; heartbeats and appends are left out (see db/functions/signal_session_row.sql).
create trigger sessions_signal_update
  after update on sessions
  for each row
  when (
    old.status is distinct from new.status
    or old.waking is distinct from new.waking
    or old.title is distinct from new.title
    or old.model is distinct from new.model
    or old.reasoning_effort is distinct from new.reasoning_effort
    or old.permission_mode is distinct from new.permission_mode
    or old.approval_mode is distinct from new.approval_mode
    or old.open_approval_count is distinct from new.open_approval_count
    or old.end_reason is distinct from new.end_reason
    or old.host_name is distinct from new.host_name
    or old.deleted_at is distinct from new.deleted_at
    or old.last_failure is distinct from new.last_failure
    or old.raw_uploaded_at is distinct from new.raw_uploaded_at
    or old.harness_version is distinct from new.harness_version
  )
  execute function signal_session_row();

create trigger sessions_bump_revision
  before update on sessions
  for each row execute function bump_revision();

create trigger sessions_clear_waking
  before update of status, waking on sessions
  for each row execute function clear_waking_on_status();

create trigger sessions_signal_insert
  after insert on sessions
  for each row execute function signal_session_insert();
