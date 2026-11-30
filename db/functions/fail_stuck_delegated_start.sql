-- A delegated session that is still starting after the interval never launched. It ends the way a failed start ends:
-- the session as start_failed, its run failed, and the messages still waiting for it failed too, so nothing stays queued
-- for a session that will never take it. A machine the slow launch may still create is destroyed by the cloud reconciler,
-- which removes the sandbox of every ended session.
create or replace function fail_stuck_delegated_start(p_older_than interval)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
begin
  select coalesce(array_agg(id), '{}') into v_ids from (
    select id from sessions
    where started_via = 'session_control' and status = 'starting' and started_at < now() - p_older_than
    for update skip locked
  ) stuck;

  update sessions
  set status = 'ended', ended_at = now(), end_reason = 'start_failed', open_approval_count = 0
  where id = any(v_ids);

  update agent_runs
  set status = 'failed', completed_at = now(), failure_code = 'start_failed', failure_detail = 'The session did not start in time'
  where session_id = any(v_ids) and status in ('queued', 'preparing', 'running', 'validating', 'committing');

  update session_inputs
  set state = 'failed', reason = 'session_ended', updated_at = now()
  where session_id = any(v_ids) and state = 'queued';

  return coalesce(array_length(v_ids, 1), 0);
end;
$$;

revoke all on function fail_stuck_delegated_start(interval) from public;
grant execute on function fail_stuck_delegated_start(interval) to service_role;
