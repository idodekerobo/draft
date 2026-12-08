-- Teams are opt-in by name, and the task a lead sends carries a source so the app does not show it as the owner's.
alter table sessions add column team_name text;
comment on column sessions.team_name is 'The team a delegated session joined under its parent. Null for a solo session.';

drop function if exists admit_delegated_session(uuid, uuid, uuid, uuid, text, text, jsonb, boolean, text);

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
    if v_session.team_name is distinct from v_team or v_session.task_summary is distinct from p_session->>'task_summary' then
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
      agent_name, task_summary, team_name
    ) values (
      (p_session->>'id')::uuid, p_workspace_id, p_owner_user_id, p_session->>'harness', p_session->>'model',
      p_session->>'reasoning_effort', p_session->>'host_id', null, p_session->>'git_remote', p_session->>'folder_name',
      p_session->>'title', p_session->'seed', p_session->>'execution_target', p_session->>'adapter_id', 'starting',
      p_caller_session_id, p_requesting_run_id, v_key, 'session_control',
      v_name, p_session->>'task_summary', v_team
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
