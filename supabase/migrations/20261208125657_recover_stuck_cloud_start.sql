-- One recovery path for a cloud session whose start or wake is stuck.
--
-- A start attempt is a session's first start or one wake. sessions.attempt_started_at is its clock: the insert sets it
-- (column default) and the wake claim sets it again. Before this, three functions timed attempts from started_at,
-- last_seen or the newest run, and a woken delegated session was ended as a stuck first start.

alter table sessions add column attempt_started_at timestamptz not null default now();

update sessions s
set attempt_started_at = coalesce(
  (select max(r.created_at) from agent_runs r where r.session_id = s.id),
  s.started_at
);

-- waking is true only while a wake is starting. One trigger keeps that, whatever moves the status.
create or replace function clear_waking_on_status()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status <> 'starting' then
    new.waking := false;
  end if;
  return new;
end;
$$;

create trigger sessions_clear_waking
  before update of status, waking on sessions
  for each row execute function clear_waking_on_status();

update sessions set waking = false where waking and status <> 'starting';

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

-- Ends an idle sleeping cloud session so its volume can be destroyed. Refused while a message waits for it, or when it
-- had an event since the caller's cutoff. Input inserts lock the session row FOR SHARE, so this update and an insert
-- are ordered.
create or replace function claim_idle_cloud_session_expiry(p_session_id uuid, p_workspace_id uuid, p_cutoff timestamptz)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update sessions s
  set status = 'ended', end_reason = 'expired', ended_at = now()
  where s.id = p_session_id and s.workspace_id = p_workspace_id
    and s.status = 'sleeping'
    and s.last_event_at < p_cutoff
    and not exists (select 1 from session_inputs i where i.session_id = s.id and i.state in ('queued', 'delivering'));

  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function claim_idle_cloud_session_expiry(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function claim_idle_cloud_session_expiry(uuid, uuid, timestamptz) to service_role;

drop function if exists fail_stuck_delegated_start(interval);
drop function if exists fail_interrupted_session_start(uuid, uuid, timestamptz);
drop function if exists recover_cloud_session_wake(uuid, uuid, timestamptz);
