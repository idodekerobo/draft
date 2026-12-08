-- A Workspace Cloud Environment: what a workspace's cloud sessions may reach and, later, the image they boot. A session
-- uses one only when its start names it. Every member of the workspace may read and edit it; its variable values are
-- in workspace_cloud_environment_variables.
-- RLS is enabled with zero policies: only the service role reads it, through the cloud.environments tools.
-- `allowed_destinations` are `host:port` entries the sandbox's restricted network also allows.
-- `image_dockerfile` and the `image_*` columns are saved only: nothing builds or boots them yet.
-- A deleted environment is kept (deleted_at), so a session that used it fails clearly instead of losing it.
create table workspace_cloud_environments (
  id                   uuid primary key default gen_random_uuid(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  name                 text not null check (name ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  allowed_destinations text[] not null default '{}',
  image_dockerfile     text check (length(image_dockerfile) <= 65536),
  image_ref            text,
  image_build_status   text check (image_build_status in ('pending', 'building', 'ready', 'failed')),
  image_build_error    text,
  created_by_user_id   uuid references users(id) on delete set null,
  updated_by_user_id   uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  deleted_at           timestamptz,

  unique (id, workspace_id)
);

create unique index workspace_cloud_environments_name_idx
  on workspace_cloud_environments (workspace_id, name) where deleted_at is null;

alter table workspace_cloud_environments enable row level security;

grant select, insert, update on table workspace_cloud_environments to service_role;

-- The env vars of a Workspace Cloud Environment. A value is encrypted with the credential key (see
-- backend/src/credentials/crypto.ts) and is never returned by a tool: only a cloud session that uses the environment
-- gets it, in its sandbox.
-- RLS is enabled with zero policies: only the service role reads it. Do not add an `authenticated` select policy here.
create table workspace_cloud_environment_variables (
  id                     uuid primary key default gen_random_uuid(),
  workspace_id           uuid not null,
  cloud_environment_id   uuid not null,
  name                   text not null check (name ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
  encrypted_value        bytea not null,
  encryption_key_version text not null,
  updated_by_user_id     uuid references users(id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),

  unique (cloud_environment_id, name),
  foreign key (cloud_environment_id, workspace_id)
    references workspace_cloud_environments(id, workspace_id) on delete cascade
);

alter table workspace_cloud_environment_variables enable row level security;

grant select, insert, update, delete on table workspace_cloud_environment_variables to service_role;

alter table sessions add column cloud_environment_id uuid references workspace_cloud_environments(id);
comment on column sessions.cloud_environment_id is 'The Workspace Cloud Environment the session''s start named. Read again on each wake.';

-- Admits a session started by another session's agent. One transaction per owner at a time, so the limits hold
-- under concurrent starts: depth 2, 5 active per owner, 3 per requesting run. A repeat of the same request returns
-- the session it made, before any limit applies. A name is unique among the caller's children; none given becomes
-- agent-1, agent-2 and so on. p_team_name puts the session in a named team under the same caller; p_source tags the
-- task input so the app shows it as the lead's message.
create or replace function admit_delegated_session(
  p_workspace_id uuid,
  p_owner_user_id uuid,
  p_caller_session_id uuid,
  p_requesting_run_id uuid,
  p_request_id text,
  p_task text,
  p_session jsonb,
  p_watch boolean,
  p_name text default null,
  p_team_name text default null,
  p_source jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text := 'start:' || p_owner_user_id || ':' || p_request_id;
  v_session sessions%rowtype;
  v_existing boolean := false;
  v_input_id uuid;
  v_watch_id uuid;
  v_depth integer;
  v_name text := nullif(btrim(p_name), '');
  v_n integer := 0;
  v_team text := nullif(btrim(p_team_name), '');
begin
  perform pg_advisory_xact_lock(hashtext('delegate:' || p_owner_user_id));

  select * into v_session from sessions where workspace_id = p_workspace_id and idempotency_key = v_key;
  if found then
    v_existing := true;
    -- A retry must ask for the same session. Different arguments under one request id are refused, never applied.
    if v_session.team_name is distinct from v_team or v_session.task_summary is distinct from p_session->>'task_summary'
       or v_session.cloud_environment_id is distinct from (p_session->>'cloud_environment_id')::uuid then
      raise exception 'request_conflict';
    end if;
  else
    if p_caller_session_id is not null then
      with recursive chain as (
        select id, parent_session_id, 1 as depth from sessions where id = p_caller_session_id
        union all
        select s.id, s.parent_session_id, c.depth + 1
        from sessions s join chain c on s.id = c.parent_session_id
        where c.depth < 10
      )
      select count(*) - 1 into v_depth from chain;
      if v_depth >= 2 then
        raise exception 'too_deep';
      end if;
    end if;
    if (select count(*) from sessions
        where owner_user_id = p_owner_user_id and started_via = 'session_control' and status <> 'ended') >= 5 then
      raise exception 'too_many_children';
    end if;
    if p_requesting_run_id is not null
       and (select count(*) from sessions where requested_by_run_id = p_requesting_run_id) >= 3 then
      raise exception 'outside_limits';
    end if;

    if v_name is null and p_caller_session_id is not null then
      loop
        v_n := v_n + 1;
        exit when not exists (select 1 from sessions where parent_session_id = p_caller_session_id and agent_name = 'agent-' || v_n);
      end loop;
      v_name := 'agent-' || v_n;
    end if;
    if v_name is not null and p_caller_session_id is not null
       and exists (select 1 from sessions where parent_session_id = p_caller_session_id and agent_name = v_name) then
      raise exception 'name_taken';
    end if;

    insert into sessions (
      id, workspace_id, owner_user_id, harness, model, reasoning_effort, host_id, host_name, git_remote, folder_name,
      title, seed, execution_target, adapter_id, status, parent_session_id, requested_by_run_id, idempotency_key, started_via,
      agent_name, task_summary, team_name, cloud_environment_id
    ) values (
      (p_session->>'id')::uuid, p_workspace_id, p_owner_user_id, p_session->>'harness', p_session->>'model',
      p_session->>'reasoning_effort', p_session->>'host_id', null, p_session->>'git_remote', p_session->>'folder_name',
      p_session->>'title', p_session->'seed', p_session->>'execution_target', p_session->>'adapter_id', 'starting',
      p_caller_session_id, p_requesting_run_id, v_key, 'session_control',
      v_name, p_session->>'task_summary', v_team, (p_session->>'cloud_environment_id')::uuid
    )
    returning * into v_session;
  end if;

  insert into session_inputs (session_id, workspace_id, author_user_id, author_name, kind, payload, request_id)
  values (
    v_session.id, p_workspace_id, p_owner_user_id, 'Draft', 'message',
    case when p_source is null then jsonb_build_object('text', p_task) else jsonb_build_object('text', p_task, 'source', p_source) end,
    p_request_id || ':task'
  )
  on conflict (session_id, request_id) where request_id is not null do nothing;
  select id into v_input_id from session_inputs where session_id = v_session.id and request_id = p_request_id || ':task';

  if p_watch and p_caller_session_id is not null then
    insert into session_watches (workspace_id, watcher_session_id, target_session_id, target_input_id, created_by_run_id)
    values (p_workspace_id, p_caller_session_id, v_session.id, v_input_id, p_requesting_run_id)
    on conflict do nothing;
    select id into v_watch_id from session_watches
    where watcher_session_id = p_caller_session_id and target_input_id = v_input_id
    order by created_at desc limit 1;
  end if;

  return jsonb_build_object('session_id', v_session.id, 'input_id', v_input_id, 'watch_id', v_watch_id, 'existing', v_existing, 'status', v_session.status, 'name', v_session.agent_name, 'team', v_session.team_name);
end;
$$;

revoke all on function admit_delegated_session(uuid, uuid, uuid, uuid, text, text, jsonb, boolean, text, text, jsonb) from public;
grant execute on function admit_delegated_session(uuid, uuid, uuid, uuid, text, text, jsonb, boolean, text, text, jsonb) to service_role;

-- Creates the session and its first queued message together. A retry returns the
-- original row; a changed owner, workspace or start intent cannot reuse its id.
create or replace function create_interactive_session(p_session jsonb, p_first_message text, p_fingerprint text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_session sessions%rowtype;
  v_id uuid := (p_session->>'id')::uuid;
  v_workspace uuid := (p_session->>'workspace_id')::uuid;
  v_owner uuid := (p_session->>'owner_user_id')::uuid;
  v_first_input_id uuid := gen_random_uuid();
begin
  if p_fingerprint is null or length(p_fingerprint) <> 64 then raise exception 'start_request_conflict'; end if;
  insert into sessions (
    id, workspace_id, owner_user_id, host_id, host_name, folder_name, git_remote,
    harness, harness_version, model, reasoning_effort, native_session_id, previous_session_id,
    permission_mode, approval_mode, execution_target, adapter_id, status, seed, title, start_request, cloud_environment_id
  ) values (
    v_id, v_workspace, v_owner, p_session->>'host_id', p_session->>'host_name',
    p_session->>'folder_name', p_session->>'git_remote', p_session->>'harness',
    p_session->>'harness_version', p_session->>'model', p_session->>'reasoning_effort',
    p_session->>'native_session_id', (p_session->>'previous_session_id')::uuid,
    p_session->>'permission_mode', p_session->>'approval_mode', p_session->>'execution_target',
    p_session->>'adapter_id', 'starting', p_session->'seed', p_session->>'title',
    jsonb_build_object('fingerprint', p_fingerprint, 'first_input_id', v_first_input_id),
    (p_session->>'cloud_environment_id')::uuid
  ) on conflict (id) do nothing returning * into v_session;
  if not found then
    select * into v_session from sessions where id = v_id for update;
    if not found or v_session.deleted_at is not null or v_session.workspace_id <> v_workspace
      or v_session.owner_user_id <> v_owner
      or v_session.start_request->>'fingerprint' is distinct from p_fingerprint then
      raise exception 'start_request_conflict';
    end if;
    return jsonb_build_object('session', to_jsonb(v_session), 'created', false);
  end if;
  if p_first_message is not null then
    perform create_session_input_with_id(v_id, v_workspace, v_owner, null, 'message',
      jsonb_build_object('text', p_first_message), v_first_input_id);
  end if;
  return jsonb_build_object('session', to_jsonb(v_session), 'created', true);
end;
$$;
revoke all on function create_interactive_session(jsonb, text, text) from public, anon, authenticated;
grant execute on function create_interactive_session(jsonb, text, text) to service_role;
