-- The cloud sessions whose disk the expiry sweep should snapshot: sleeping ones idle past the cutoff, and ended
-- ones (except cleared) whose last event is past it. Oldest first.
-- A failed expiry keeps sandbox_op_at as the time of its try; the sweep waits 6 hours before it tries again.
create or replace function list_expiring_cloud_sessions(p_cutoff timestamptz, p_limit integer)
returns table (id uuid, workspace_id uuid, status text, sandbox_volume jsonb, sandbox_snapshot jsonb)
language sql
stable
security definer
set search_path = public
as $$
  select s.id, s.workspace_id, s.status, s.sandbox_volume, s.sandbox_snapshot
  from sessions s
  where s.execution_target = 'sandbox'
    and s.sandbox_volume is not null
    and s.deleted_at is null
    and s.status in ('sleeping', 'ended')
    and s.end_reason is distinct from 'cleared'
    and coalesce(s.last_event_at, s.ended_at, s.started_at) < p_cutoff
    and (s.sandbox_op_at is null or s.sandbox_op_at < now() - interval '6 hours')
  order by coalesce(s.last_event_at, s.ended_at, s.started_at)
  limit p_limit;
$$;

revoke all on function list_expiring_cloud_sessions(timestamptz, integer) from public, anon, authenticated;
grant execute on function list_expiring_cloud_sessions(timestamptz, integer) to service_role;
