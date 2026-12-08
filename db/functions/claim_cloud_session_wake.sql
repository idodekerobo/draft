-- Moves a sleeping cloud session to starting, so a wake can start its next run.
-- Returns true for the one caller that moved it, so two sends to a sleeping session start one run.
-- It also sets last_seen: the stale-session sweep would mark the new host host_offline before its first heartbeat.
-- attempt_started_at times the wake: its run is created later, so the newest run is the old one until then.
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
      last_seen = now(),
      attempt_started_at = now()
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
