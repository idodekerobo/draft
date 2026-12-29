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

revoke all on function settle_wake_retry(uuid, boolean) from public, anon, authenticated;
grant execute on function settle_wake_retry(uuid, boolean) to service_role;
