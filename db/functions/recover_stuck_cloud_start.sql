-- Settles one stuck start attempt of a cloud session. The caller has checked the machine; this decides under the row
-- lock, and skips when a newer attempt began after the caller read the session.
--   slept    the session has history (a run that slept) and a volume: it sleeps, and its queued messages can wake it.
--   ended    it never finished a first run: ended as start_failed, and its waiting messages fail.
--   skipped  it is no longer stuck, a newer attempt began, or the attempt is younger than its timeout.
-- Every active run of the session is failed first. Lock order: session, then runs (as sleep_cloud_session).
create or replace function recover_stuck_cloud_start(
  p_session_id uuid,
  p_workspace_id uuid,
  p_attempt_started_at timestamptz,
  p_wake_run_id uuid,
  p_first_start_timeout interval,
  p_wake_timeout interval,
  p_detail text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session sessions%rowtype;
  v_has_history boolean;
  v_timeout interval;
begin
  select * into v_session from sessions where id = p_session_id and workspace_id = p_workspace_id for update;
  if not found
    or v_session.execution_target <> 'sandbox'
    or v_session.session_type <> 'interactive'
    or v_session.deleted_at is not null
    or v_session.status not in ('starting', 'host_offline')
    or v_session.attempt_started_at is distinct from p_attempt_started_at
    or v_session.wake_run_id is distinct from p_wake_run_id then
    return 'skipped';
  end if;

  v_has_history := exists (select 1 from agent_runs where session_id = p_session_id and sleep_committed_at is not null);
  v_timeout := p_first_start_timeout;
  if v_has_history then
    v_timeout := p_wake_timeout;
  end if;
  if v_session.attempt_started_at > now() - v_timeout then
    return 'skipped';
  end if;

  update agent_runs
  set status = 'failed', completed_at = now(), failure_code = 'host_lost', failure_detail = p_detail
  where session_id = p_session_id and status in ('queued', 'preparing', 'running', 'validating', 'committing');

  if v_has_history and v_session.sandbox_volume is not null then
    update sessions set status = 'sleeping' where id = p_session_id;
    return 'slept';
  end if;

  update sessions
  set status = 'ended', ended_at = now(), end_reason = 'start_failed', open_approval_count = 0
  where id = p_session_id;
  update session_inputs
  set state = 'failed', reason = 'session_ended', updated_at = now()
  where session_id = p_session_id and state in ('queued', 'delivering');
  return 'ended';
end;
$$;

revoke all on function recover_stuck_cloud_start(uuid, uuid, timestamptz, uuid, interval, interval, text) from public, anon, authenticated;
grant execute on function recover_stuck_cloud_start(uuid, uuid, timestamptz, uuid, interval, interval, text) to service_role;
