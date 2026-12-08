-- At expiry a cloud session's volume is saved as a provider snapshot, then deleted. Its owner can still resume it
-- until the snapshot expires: a restore makes a new volume from the snapshot, then the normal revive and wake run.

-- The provider snapshot: { provider, id, region, sizeGb, createdAt, expiresAt }. Provider ids only, no secrets.
alter table sessions add column sandbox_snapshot jsonb;
-- Held while an expiry or a restore changes the session's disk, so the two never overlap. A crashed holder's
-- lock is taken over after 30 minutes.
alter table sessions add column sandbox_op_id uuid;
alter table sessions add column sandbox_op_at timestamptz;

create index sessions_expiry_idx on sessions (coalesce(last_event_at, ended_at, started_at))
  where execution_target = 'sandbox' and sandbox_volume is not null and deleted_at is null and status in ('sleeping', 'ended');

-- The cloud sessions whose disk the expiry sweep should snapshot: sleeping ones idle past the cutoff, and ended
-- ones (except cleared) whose last event is past it. Oldest first.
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
  order by coalesce(s.last_event_at, s.ended_at, s.started_at)
  limit p_limit;
$$;

revoke all on function list_expiring_cloud_sessions(timestamptz, integer) from public, anon, authenticated;
grant execute on function list_expiring_cloud_sessions(timestamptz, integer) to service_role;

-- Takes the disk lock for an expiry. A sleeping session also ends as expired, unless a message waits for it; an
-- ended one keeps its reason. Refused when the session had an event since the cutoff, which a revive sets.
create or replace function claim_cloud_session_snapshot(p_session_id uuid, p_workspace_id uuid, p_cutoff timestamptz, p_op_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update sessions s
  set status = 'ended',
      end_reason = case when s.status = 'sleeping' then 'expired' else s.end_reason end,
      ended_at = coalesce(s.ended_at, now()),
      sandbox_op_id = p_op_id,
      sandbox_op_at = now()
  where s.id = p_session_id and s.workspace_id = p_workspace_id
    and s.execution_target = 'sandbox'
    and s.deleted_at is null
    and s.sandbox_volume is not null
    and s.end_reason is distinct from 'cleared'
    and (s.sandbox_op_id is null or s.sandbox_op_at < now() - interval '30 minutes')
    and coalesce(s.last_event_at, s.ended_at, s.started_at) < p_cutoff
    and (
      (s.status = 'sleeping' and not exists (select 1 from session_inputs i where i.session_id = s.id and i.state in ('queued', 'delivering')))
      or s.status = 'ended'
    );

  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function claim_cloud_session_snapshot(uuid, uuid, timestamptz, uuid) from public, anon, authenticated;
grant execute on function claim_cloud_session_snapshot(uuid, uuid, timestamptz, uuid) to service_role;

-- Takes the disk lock so the owner's ended session can get a new volume from its snapshot. Returns ok, not_owner,
-- not_resumable (no snapshot, or it has expired), has_volume (no restore needed) or busy.
create or replace function claim_cloud_session_restore(p_session_id uuid, p_workspace_id uuid, p_user_id uuid, p_op_id uuid)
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
  if v_session.session_type <> 'interactive' or v_session.execution_target <> 'sandbox' or v_session.status <> 'ended'
     or v_session.end_reason is not distinct from 'cleared' then
    return 'not_resumable';
  end if;
  if v_session.sandbox_op_id is not null and v_session.sandbox_op_at >= now() - interval '30 minutes' then return 'busy'; end if;
  if v_session.sandbox_volume is not null then return 'has_volume'; end if;
  if v_session.sandbox_snapshot is null
     or coalesce((v_session.sandbox_snapshot->>'expiresAt')::timestamptz, 'infinity') <= now() then
    return 'not_resumable';
  end if;

  update sessions set sandbox_op_id = p_op_id, sandbox_op_at = now() where id = v_session.id;
  return 'ok';
end;
$$;

revoke all on function claim_cloud_session_restore(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function claim_cloud_session_restore(uuid, uuid, uuid, uuid) to service_role;

-- Revive now also waits while an expiry or restore holds the disk lock.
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
  if v_session.sandbox_op_id is not null and v_session.sandbox_op_at >= now() - interval '30 minutes' then return 'busy'; end if;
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
      sandbox_op_id = null,
      sandbox_op_at = null,
      wake_retry_attempts = 0,
      wake_retry_at = null,
      resumed_at = now(),
      last_event_at = now()
  where id = v_session.id;
  return 'ok';
end;
$$;

-- A folder seed also stays while its ended session has a snapshot that has not expired.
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
  where (
      ss.status = 'ended'
      and ss.sandbox_volume is null
      and (ss.sandbox_snapshot is null or coalesce((ss.sandbox_snapshot->>'expiresAt')::timestamptz, 'infinity') <= now())
    )
     or (ss.id is null and s.created_at < p_orphan_before)
  order by s.created_at
  limit p_limit;
$$;

revoke all on function list_stale_session_seeds(timestamptz, integer) from public;
grant execute on function list_stale_session_seeds(timestamptz, integer) to service_role;
