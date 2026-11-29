-- Start intent is persisted for safe retries; orchestration stays in TypeScript.
alter table sessions add column if not exists start_request jsonb;
alter table sessions add column if not exists waking boolean not null default false;
alter table sessions add column if not exists wake_run_id uuid;

-- Adds an input to a session's queue. The author is the caller's user id and
-- display name, taken by the backend from the JWT. An ended session takes no input,
-- and a routine session never does: nothing is listening for it.
-- A null p_author_name is filled with the author's display name, or their email.
create or replace function create_session_input_with_id(
  p_session_id uuid,
  p_workspace_id uuid,
  p_author_user_id uuid,
  p_author_name text,
  p_kind text,
  p_payload jsonb,
  p_client_input_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_type text;
  v_row session_inputs%rowtype;
  v_name text;
  v_target text;
  v_owner uuid;
  v_home boolean;
  v_existing session_inputs%rowtype;
  v_queued integer;
  v_chars bigint;
begin
  select s.status, s.session_type, s.execution_target, s.owner_user_id,
         coalesce((to_jsonb(s)->>'is_home')::boolean, false)
    into v_status, v_type, v_target, v_owner, v_home
  from sessions s
  where id = p_session_id and workspace_id = p_workspace_id
  for update;

  if not found then
    raise exception 'session_not_found';
  end if;
  if v_home and v_owner is distinct from p_author_user_id then raise exception 'session_not_found'; end if;
  if p_client_input_id is not null then
    select * into v_existing from session_inputs where id = p_client_input_id;
    if found then
      if v_existing.session_id <> p_session_id or v_existing.workspace_id <> p_workspace_id
        or v_existing.author_user_id <> p_author_user_id or v_existing.kind <> p_kind
        or (v_existing.payload - 'steer') is distinct from (coalesce(p_payload, '{}'::jsonb) - 'steer') then
        raise exception 'input_request_conflict';
      end if;
      return to_jsonb(v_existing) || jsonb_build_object('session_status', v_status, 'execution_target', v_target);
    end if;
  end if;
  if v_type = 'routine' then
    raise exception 'routine_read_only';
  end if;
  if v_status = 'ended' then
    raise exception 'session_ended';
  end if;
  select count(*) filter (where state = 'queued'),
         coalesce(sum(char_length(payload->>'text')) filter (where kind = 'message'), 0)
    into v_queued, v_chars from session_inputs
    where session_id = p_session_id and state in ('queued', 'delivering');
  if p_kind = 'message' and v_chars + coalesce(char_length(p_payload->>'text'), 0) > 4194304 then
    raise exception 'queue_too_large';
  end if;
  if v_queued >= 20 then raise exception 'queue_full'; end if;

  if p_author_name is null then
    select coalesce(display_name, email) into v_name from users where id = p_author_user_id;
  end if;

  insert into session_inputs (id, session_id, workspace_id, author_user_id, author_name, kind, payload)
  values (coalesce(p_client_input_id, gen_random_uuid()), p_session_id, p_workspace_id, p_author_user_id, coalesce(p_author_name, v_name, 'A teammate'), p_kind, coalesce(p_payload, '{}'::jsonb))
  returning * into v_row;

  return to_jsonb(v_row) || jsonb_build_object('session_status', v_status, 'execution_target', v_target);
end;
$$;

revoke all on function create_session_input_with_id(uuid, uuid, uuid, text, text, jsonb, uuid) from public, anon, authenticated;
grant execute on function create_session_input_with_id(uuid, uuid, uuid, text, text, jsonb, uuid) to service_role;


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
    permission_mode, approval_mode, execution_target, adapter_id, status, seed, title, start_request
  ) values (
    v_id, v_workspace, v_owner, p_session->>'host_id', p_session->>'host_name',
    p_session->>'folder_name', p_session->>'git_remote', p_session->>'harness',
    p_session->>'harness_version', p_session->>'model', p_session->>'reasoning_effort',
    p_session->>'native_session_id', (p_session->>'previous_session_id')::uuid,
    p_session->>'permission_mode', p_session->>'approval_mode', p_session->>'execution_target',
    p_session->>'adapter_id', 'starting', p_session->'seed', p_session->>'title',
    jsonb_build_object('fingerprint', p_fingerprint, 'first_input_id', v_first_input_id)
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
  perform create_session_input_with_id(v_id, v_workspace, v_owner, null, 'message',
    jsonb_build_object('text', p_first_message), v_first_input_id);
  return jsonb_build_object('session', to_jsonb(v_session), 'created', true);
end;
$$;
revoke all on function create_interactive_session(jsonb, text, text) from public, anon, authenticated;
grant execute on function create_interactive_session(jsonb, text, text) to service_role;

create or replace function claim_cloud_session_wake(p_session_id uuid, p_workspace_id uuid, p_run_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update sessions
  set status = 'starting',
      waking = true,
      wake_run_id = p_run_id,
      last_seen = now()
  where id = p_session_id and workspace_id = p_workspace_id
    and execution_target = 'sandbox'
    and status = 'sleeping' and deleted_at is null;

  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function claim_cloud_session_wake(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function claim_cloud_session_wake(uuid, uuid, uuid) to service_role;

create or replace function claim_cloud_session_wake(p_session_id uuid, p_workspace_id uuid)
returns boolean language sql security definer set search_path = public as $$
  select claim_cloud_session_wake(p_session_id, p_workspace_id, null::uuid);
$$;
revoke all on function claim_cloud_session_wake(uuid, uuid) from public, anon, authenticated;
grant execute on function claim_cloud_session_wake(uuid, uuid) to service_role;

create or replace function fail_interrupted_session_start(p_session_id uuid, p_workspace_id uuid, p_before timestamptz)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_session sessions%rowtype;
begin
  select * into v_session from sessions
  where id = p_session_id and workspace_id = p_workspace_id for update;
  if not found or v_session.execution_target <> 'sandbox' or v_session.start_request is null
    or v_session.status not in ('starting', 'host_offline') or v_session.deleted_at is not null
    or v_session.started_at >= p_before
    or exists(select 1 from agent_runs where session_id = p_session_id) then return false; end if;
  update sessions set status = 'ended', ended_at = now(), end_reason = 'start_failed' where id = p_session_id;
  update session_inputs set state = 'failed', reason = 'session_ended', updated_at = now()
    where session_id = p_session_id and state in ('queued', 'delivering');
  return true;
end;
$$;
revoke all on function fail_interrupted_session_start(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function fail_interrupted_session_start(uuid, uuid, timestamptz) to service_role;

create or replace function recover_cloud_session_wake(p_session_id uuid, p_workspace_id uuid, p_before timestamptz)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_session sessions%rowtype;
begin
  select * into v_session from sessions
    where id = p_session_id and workspace_id = p_workspace_id for update;
  if not found or v_session.execution_target <> 'sandbox' or not v_session.waking
    or v_session.status not in ('starting', 'host_offline') or v_session.deleted_at is not null
    or v_session.last_seen >= p_before
    or exists(select 1 from agent_runs where session_id = p_session_id
      and status in ('queued', 'preparing', 'running', 'validating', 'committing')) then return false; end if;
  update sessions set status = 'sleeping' where id = p_session_id;
  return true;
end;
$$;
revoke all on function recover_cloud_session_wake(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function recover_cloud_session_wake(uuid, uuid, timestamptz) to service_role;

drop trigger if exists sessions_signal_update on sessions;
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
  )
  execute function signal_session_row();
