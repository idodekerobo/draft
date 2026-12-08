-- Returns ok, not_ended (it is already running or sleeping), not_owner, not_resumable or busy (a run of it is still
-- active, such as one that is still shutting down from the end). The row lock orders it against a wake or an end.
-- It also waits while an expiry or restore holds the disk lock (sandbox_op_id).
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

revoke all on function revive_ended_cloud_session(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function revive_ended_cloud_session(uuid, uuid, uuid) to service_role;
