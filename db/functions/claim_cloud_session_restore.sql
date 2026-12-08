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
