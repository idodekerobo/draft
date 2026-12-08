-- A light session view: the latest transcript page plus the few session fields that change during a turn and the
-- open approvals. The client uses it for refreshes caused only by new events, and reads the full view otherwise.
-- The page comes from read_session_view, so both reads apply the same session and Home checks.
create or replace function read_session_light(
  p_workspace_id uuid, p_session_id uuid, p_viewer_user_id uuid, p_after bigint default null, p_limit integer default 200
) returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  response jsonb;
  s sessions%rowtype;
  approvals jsonb;
begin
  response := read_session_view(p_workspace_id => p_workspace_id, p_session_id => p_session_id,
    p_after => p_after, p_limit => p_limit, p_state => false, p_viewer_user_id => p_viewer_user_id);
  select * into s from sessions where id = p_session_id and workspace_id = p_workspace_id;
  select coalesce(jsonb_agg(to_jsonb(e) - 'workspace_id' - 'session_id' order by seq), '[]') into approvals
    from session_events e where e.session_id = p_session_id and e.kind = 'permission_request'
      and not exists(select 1 from session_events r where r.session_id = p_session_id
        and r.kind = 'permission_resolved' and r.payload->>'requestId' = e.payload->>'requestId');
  return response || jsonb_build_object('light', jsonb_build_object(
    'session', jsonb_build_object('id', s.id, 'last_seq', s.last_seq, 'last_turn_settled_seq', s.last_turn_settled_seq,
      'last_event_at', s.last_event_at, 'status', s.status, 'waking', s.waking,
      'open_approval_count', s.open_approval_count, 'last_failure', s.last_failure,
      'raw_uploaded_at', s.raw_uploaded_at, 'harness_version', s.harness_version),
    'approvals', approvals));
end;
$$;
revoke all on function read_session_light(uuid, uuid, uuid, bigint, integer) from public, anon, authenticated;
grant execute on function read_session_light(uuid, uuid, uuid, bigint, integer) to service_role;

-- The view shows the last failure, the raw upload and the harness version, so a change to them signals viewers too.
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
    or old.last_failure is distinct from new.last_failure
    or old.raw_uploaded_at is distinct from new.raw_uploaded_at
    or old.harness_version is distinct from new.harness_version
  )
  execute function signal_session_row();

-- A new session appears in the sidebar. A session that continues another after a /clear also tells the one it
-- continues, so that session's view shows its new link.
create or replace function signal_session_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.broadcast_signal('signals:workspace:' || new.workspace_id, 'sessions');
  if new.previous_session_id is not null and exists(
    select 1 from public.sessions where id = new.previous_session_id and workspace_id = new.workspace_id
  ) then
    perform public.broadcast_signal('signals:session:' || new.previous_session_id, 'session');
  end if;
  return null;
end;
$$;
