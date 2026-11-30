-- When the scheduled retry may next try to wake a sleeping session that has a message waiting, and how many times it has tried.
alter table sessions
  add column wake_retry_at timestamptz,
  add column wake_retry_attempts integer not null default 0;
create index sessions_wake_retry_idx on sessions (wake_retry_at nulls first)
  where status = 'sleeping' and execution_target = 'sandbox' and deleted_at is null;

-- A bounded batch of sleeping cloud sessions that have a message waiting for a machine, for the scheduled retry. Each
-- session returned is leased to the caller: its next attempt is pushed out by p_lease, so a second backend, or the next
-- tick, does not pick it up while the first is working, and a worker that dies loses the lease by the clock. The wake claim
-- (claim_cloud_session_wake) still decides which caller starts the machine. Sessions that failed to wake wait longer each
-- time (see settle_wake_retry), and the oldest due ones come first so a backlog cannot starve a session.
create or replace function claim_sleeping_sessions_with_inputs(p_limit integer, p_lease interval, p_max_attempts integer)
returns table (session_id uuid, workspace_id uuid, attempts integer)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with due as (
    select s.id
    from sessions s
    where s.execution_target = 'sandbox'
      and s.status = 'sleeping'
      and s.deleted_at is null
      and not s.waking
      and s.wake_retry_attempts < p_max_attempts
      and (s.wake_retry_at is null or s.wake_retry_at <= now())
      and exists (select 1 from session_inputs i where i.session_id = s.id and i.state in ('queued', 'delivering'))
    order by coalesce(s.wake_retry_at, '-infinity'::timestamptz), s.id
    limit p_limit
    for update of s skip locked
  )
  update sessions s
  set wake_retry_at = now() + p_lease, wake_retry_attempts = s.wake_retry_attempts + 1
  from due
  where s.id = due.id
  returning s.id, s.workspace_id, s.wake_retry_attempts;
end;
$$;

revoke all on function claim_sleeping_sessions_with_inputs(integer, interval, integer) from public;
grant execute on function claim_sleeping_sessions_with_inputs(integer, interval, integer) to service_role;

-- Ends a retry claim. A wake that started (or found another already running) clears the retry state. A failed one keeps the
-- attempt count and waits 30 seconds, doubling each time, up to 15 minutes, before the session is picked again.
create or replace function settle_wake_retry(p_session_id uuid, p_succeeded boolean)
returns void
language sql
security definer
set search_path = public
as $$
  update sessions
  set wake_retry_at = case when p_succeeded then null else now() + least(interval '15 minutes', interval '30 seconds' * power(2, greatest(wake_retry_attempts - 1, 0))) end,
      wake_retry_attempts = case when p_succeeded then 0 else wake_retry_attempts end
  where id = p_session_id;
$$;

revoke all on function settle_wake_retry(uuid, boolean) from public;
grant execute on function settle_wake_retry(uuid, boolean) to service_role;
