-- Fixes to the cloud session snapshot functions.

-- When a session's snapshot expires. No expiresAt means the provider keeps it; a malformed value counts as expired,
-- so one bad row cannot stop a sweep.
create or replace function cloud_snapshot_expires_at(p_snapshot jsonb)
returns timestamptz
language plpgsql
stable
set search_path = public
as $$
begin
  if p_snapshot is null then return null; end if;
  if p_snapshot->>'expiresAt' is null then return 'infinity'; end if;
  return (p_snapshot->>'expiresAt')::timestamptz;
exception when others then
  return '-infinity';
end;
$$;

revoke all on function cloud_snapshot_expires_at(jsonb) from public, anon, authenticated;

-- A failed expiry keeps sandbox_op_at as the time of its try. The sweep waits 6 hours before it tries that session
-- again, so sessions that keep failing cannot fill every batch.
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
  if v_session.sandbox_snapshot is null or cloud_snapshot_expires_at(v_session.sandbox_snapshot) <= now() then
    return 'not_resumable';
  end if;

  update sessions set sandbox_op_id = p_op_id, sandbox_op_at = now() where id = v_session.id;
  return 'ok';
end;
$$;

revoke all on function claim_cloud_session_restore(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function claim_cloud_session_restore(uuid, uuid, uuid, uuid) to service_role;

-- Also closes the function to anon and authenticated: it lists seed object names across workspaces.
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
      and (ss.sandbox_snapshot is null or cloud_snapshot_expires_at(ss.sandbox_snapshot) <= now())
    )
     or (ss.id is null and s.created_at < p_orphan_before)
  order by s.created_at
  limit p_limit;
$$;

revoke all on function list_stale_session_seeds(timestamptz, integer) from public, anon, authenticated;
grant execute on function list_stale_session_seeds(timestamptz, integer) to service_role;
