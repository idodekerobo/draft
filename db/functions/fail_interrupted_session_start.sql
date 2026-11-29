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
