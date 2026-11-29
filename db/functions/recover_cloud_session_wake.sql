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
