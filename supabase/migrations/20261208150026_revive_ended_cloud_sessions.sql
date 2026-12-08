-- An ended cloud session keeps its sandbox volume, so its owner can resume it. Revive puts it back to sleeping on that
-- volume, and the normal wake starts its next run.

-- When the session was last revived. The wake counts failed runs toward its restart limit only after this.
alter table sessions add column resumed_at timestamptz;
-- When the reconcile sweep removed the machine of an ended session and kept its volume. Null again after a revive.
alter table sessions add column sandbox_machine_released_at timestamptz;

-- Returns ok, not_ended (it is already running or sleeping), not_owner, not_resumable or busy (a run of it is still
-- active, such as one that is still shutting down from the end). The row lock orders it against a wake or an end.
create or replace function revive_ended_cloud_session(p_session_id uuid, p_workspace_id uuid, p_user_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session sessions%rowtype;
begin
  select * into v_session from sessions
  where id = p_session_id and workspace_id = p_workspace_id
  for update;

  if not found or v_session.deleted_at is not null then return 'not_resumable'; end if;
  if v_session.owner_user_id is distinct from p_user_id then return 'not_owner'; end if;
  if v_session.session_type <> 'interactive' or v_session.execution_target <> 'sandbox' then return 'not_resumable'; end if;
  if v_session.status <> 'ended' then return 'not_ended'; end if;
  if v_session.end_reason is not distinct from 'cleared' or v_session.sandbox_volume is null then return 'not_resumable'; end if;
  if exists (
    select 1 from agent_runs r
    where r.session_id = v_session.id
      and r.status in ('queued', 'preparing', 'running', 'validating', 'committing')
  ) then
    return 'busy';
  end if;

  update sessions
  set status = 'sleeping',
      ended_at = null,
      end_reason = null,
      last_failure = null,
      open_approval_count = 0,
      sandbox_machine_released_at = null,
      wake_retry_attempts = 0,
      wake_retry_at = null,
      resumed_at = now(),
      last_event_at = now()
  where id = v_session.id;
  return 'ok';
end;
$$;

revoke all on function revive_ended_cloud_session(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function revive_ended_cloud_session(uuid, uuid, uuid) to service_role;

-- A folder snapshot stays while its ended session keeps a volume, since a resumed session's wake links to it.
create or replace function list_stale_session_seeds(p_orphan_before timestamptz, p_limit integer)
returns table (object_name text)
language sql
stable
security definer
set search_path = public, storage
as $$
  with seeds as materialized (
    select o.name, o.created_at, split_part(o.name, '/', 2)::uuid as session_id
    from storage.objects o
    where o.bucket_id = 'session-seeds'
      and o.name ~ '^[^/]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/seed\.tar\.gz$'
  )
  select s.name
  from seeds s
  left join sessions ss on ss.id = s.session_id
  where (ss.status = 'ended' and ss.sandbox_volume is null)
     or (ss.id is null and s.created_at < p_orphan_before)
  order by s.created_at
  limit p_limit;
$$;

revoke all on function list_stale_session_seeds(timestamptz, integer) from public;
grant execute on function list_stale_session_seeds(timestamptz, integer) to service_role;
