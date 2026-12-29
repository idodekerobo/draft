-- Marks sessions whose host has not sent a heartbeat for p_stale_after as host_offline.
-- A cloud session that is still starting is skipped: its machine boots and copies the repository before the first
-- heartbeat, which can take longer than p_stale_after. The cloud reconciler settles a start that never gets going
-- (3 minutes for a first start, 10 for a wake). A local session in starting is still swept: no reconciler covers it.
-- Routine sessions are skipped: they send no heartbeat, and the tick fails them on a timeout.
-- An embedded agent's session (execution target backend, such as Home) is skipped: no host sends a heartbeat for it, and its
-- liveness is its owner claim. It is picked out by its target, never by a list of run kinds to leave out.
-- The scheduler tick calls it. The same host's next heartbeat or append sets the session back to live.
create or replace function sweep_stale_sessions(p_stale_after interval default interval '60 seconds')
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update sessions
  set status = 'host_offline'
  where (status = 'live' or (status = 'starting' and execution_target is distinct from 'sandbox'))
    and session_type = 'interactive'
    and execution_target is distinct from 'backend'
    and last_seen < now() - p_stale_after;

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function sweep_stale_sessions(interval) from public, anon, authenticated;
grant execute on function sweep_stale_sessions(interval) to service_role;
