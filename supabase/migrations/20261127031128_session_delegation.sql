-- A session can start other sessions for its owner and be told when their replies are done.
alter table sessions
  add column parent_session_id uuid references sessions(id) on delete set null,
  add column requested_by_run_id uuid references agent_runs(id) on delete set null,
  add column started_via text;

create index sessions_parent_idx on sessions (parent_session_id) where parent_session_id is not null;
create index sessions_started_via_idx on sessions (owner_user_id)
  where started_via = 'session_control' and status <> 'ended';

alter table session_inputs add column request_id text;
create unique index session_inputs_request_idx on session_inputs (session_id, request_id) where request_id is not null;

create table session_watches (
  id                 uuid primary key default gen_random_uuid(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  watcher_session_id uuid not null references sessions(id) on delete cascade,
  target_session_id  uuid not null references sessions(id) on delete cascade,
  target_input_id    uuid not null references session_inputs(id) on delete cascade,
  status             text not null default 'active' check (status in ('active', 'delivered', 'cancelled')),
  result             jsonb,
  delivered_input_id uuid references session_inputs(id) on delete set null,
  created_by_run_id  uuid references agent_runs(id) on delete set null,
  created_at         timestamptz not null default now(),
  settled_at         timestamptz
);

create index session_watches_active_idx on session_watches (target_session_id) where status = 'active';
create unique index session_watches_once_idx on session_watches (watcher_session_id, target_input_id) where status = 'active';

alter table session_watches enable row level security;
grant select, insert, update, delete on table session_watches to service_role;

-- create_session_input takes an optional request id: a repeat returns the input it already made.
drop function create_session_input(uuid, uuid, uuid, text, text, jsonb);

create function create_session_input(
  p_session_id uuid,
  p_workspace_id uuid,
  p_author_user_id uuid,
  p_author_name text,
  p_kind text,
  p_payload jsonb,
  p_request_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_type text;
  v_home boolean;
  v_owner uuid;
  v_row session_inputs%rowtype;
  v_name text;
begin
  select status, session_type, is_home, owner_user_id into v_status, v_type, v_home, v_owner
  from sessions
  where id = p_session_id and workspace_id = p_workspace_id
  for share;

  if not found then
    raise exception 'session_not_found';
  end if;
  if v_home and v_owner is distinct from p_author_user_id then
    raise exception 'session_not_found';
  end if;

  if p_request_id is not null then
    select * into v_row from session_inputs where session_id = p_session_id and request_id = p_request_id;
    if found then
      return to_jsonb(v_row);
    end if;
  end if;

  if v_type = 'routine' then
    raise exception 'routine_read_only';
  end if;
  if v_status = 'ended' then
    raise exception 'session_ended';
  end if;
  if (select count(*) from session_inputs
      where session_id = p_session_id and state = 'queued') >= 20 then
    raise exception 'queue_full';
  end if;

  if p_author_name is null then
    select coalesce(display_name, email) into v_name from users where id = p_author_user_id;
  end if;

  insert into session_inputs (session_id, workspace_id, author_user_id, author_name, kind, payload, request_id)
  values (p_session_id, p_workspace_id, p_author_user_id, coalesce(p_author_name, v_name, 'A teammate'), p_kind, coalesce(p_payload, '{}'::jsonb), p_request_id)
  on conflict (session_id, request_id) where request_id is not null do nothing
  returning * into v_row;

  if v_row.id is null then
    select * into v_row from session_inputs where session_id = p_session_id and request_id = p_request_id;
  end if;

  return to_jsonb(v_row);
end;
$$;

revoke all on function create_session_input(uuid, uuid, uuid, text, text, jsonb, text) from public;
grant execute on function create_session_input(uuid, uuid, uuid, text, text, jsonb, text) to service_role;

-- Admits a session started by another session's agent. One transaction per owner at a time, so the limits hold
-- under concurrent starts. A repeat of the same request returns the session it made, before any limit applies.
create function admit_delegated_session(
  p_workspace_id uuid,
  p_owner_user_id uuid,
  p_caller_session_id uuid,
  p_requesting_run_id uuid,
  p_request_id text,
  p_task text,
  p_session jsonb,
  p_watch boolean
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
begin
  perform pg_advisory_xact_lock(hashtext('delegate:' || p_owner_user_id));

  select * into v_session from sessions where workspace_id = p_workspace_id and idempotency_key = v_key;
  if found then
    v_existing := true;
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

    insert into sessions (
      id, workspace_id, owner_user_id, harness, model, reasoning_effort, host_id, host_name, git_remote, folder_name,
      title, seed, execution_target, adapter_id, status, parent_session_id, requested_by_run_id, idempotency_key, started_via
    ) values (
      (p_session->>'id')::uuid, p_workspace_id, p_owner_user_id, p_session->>'harness', p_session->>'model',
      p_session->>'reasoning_effort', p_session->>'host_id', null, p_session->>'git_remote', p_session->>'folder_name',
      p_session->>'title', p_session->'seed', p_session->>'execution_target', p_session->>'adapter_id', 'starting',
      p_caller_session_id, p_requesting_run_id, v_key, 'session_control'
    )
    returning * into v_session;
  end if;

  insert into session_inputs (session_id, workspace_id, author_user_id, author_name, kind, payload, request_id)
  values (v_session.id, p_workspace_id, p_owner_user_id, 'Draft', 'message', jsonb_build_object('text', p_task), p_request_id || ':task')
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

  return jsonb_build_object('session_id', v_session.id, 'input_id', v_input_id, 'watch_id', v_watch_id, 'existing', v_existing, 'status', v_session.status);
end;
$$;

revoke all on function admit_delegated_session(uuid, uuid, uuid, uuid, text, text, jsonb, boolean) from public;
grant execute on function admit_delegated_session(uuid, uuid, uuid, uuid, text, text, jsonb, boolean) to service_role;

-- Settles a watch with the target's result and queues it for the watcher as a message from Draft. Returns the new
-- input, or null when the watch is no longer active or the watcher has ended. A cancellation wins over a delivery.
create function deliver_watch_result(p_watch_id uuid, p_result jsonb, p_text text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_watch session_watches%rowtype;
  v_watcher sessions%rowtype;
  v_input session_inputs%rowtype;
begin
  select * into v_watch from session_watches where id = p_watch_id for update;
  if not found or v_watch.status <> 'active' then
    return null;
  end if;

  select * into v_watcher from sessions where id = v_watch.watcher_session_id;
  if not found or v_watcher.status = 'ended' then
    update session_watches set status = 'cancelled', settled_at = now() where id = v_watch.id;
    return null;
  end if;

  insert into session_inputs (session_id, workspace_id, author_user_id, author_name, kind, payload, request_id)
  values (
    v_watcher.id, v_watch.workspace_id, v_watcher.owner_user_id, 'Draft', 'message',
    jsonb_build_object(
      'text', p_text, 'steer', false,
      'source', jsonb_build_object('type', 'watch_result', 'watchId', v_watch.id, 'childSessionId', v_watch.target_session_id)
    ),
    'watch:' || v_watch.id
  )
  on conflict (session_id, request_id) where request_id is not null do nothing;
  select * into v_input from session_inputs where session_id = v_watcher.id and request_id = 'watch:' || v_watch.id;

  update session_watches
  set status = 'delivered', result = p_result, delivered_input_id = v_input.id, settled_at = now()
  where id = v_watch.id;

  return to_jsonb(v_input);
end;
$$;

revoke all on function deliver_watch_result(uuid, jsonb, text) from public;
grant execute on function deliver_watch_result(uuid, jsonb, text) to service_role;

-- A delegated session that is still starting after the interval never launched. Ends it as start_failed.
create function fail_stuck_delegated_start(p_older_than interval)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update sessions
  set status = 'ended', ended_at = now(), end_reason = 'start_failed', open_approval_count = 0
  where started_via = 'session_control' and status = 'starting' and started_at < now() - p_older_than;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function fail_stuck_delegated_start(interval) from public;
grant execute on function fail_stuck_delegated_start(interval) to service_role;
