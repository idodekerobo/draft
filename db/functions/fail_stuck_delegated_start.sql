-- A delegated session that is still starting after the interval never launched. Ends it as start_failed.
create or replace function fail_stuck_delegated_start(p_older_than interval)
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
