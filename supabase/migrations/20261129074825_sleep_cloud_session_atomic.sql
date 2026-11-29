-- The moment a run put its session to sleep, kept on the run. A host that never saw the answer asks again and learns it.
alter table agent_runs add column sleep_committed_at timestamptz;

-- A cloud host's run puts its session to sleep, in one transaction. The session row is locked first, the same row every
-- input insert takes FOR SHARE, so an input is either seen here (and the sleep is refused) or lands after the sleep
-- (and the caller wakes the session). Lock order: session, then run.
--   committed        the run succeeded and the session sleeps. Also the answer to a repeat from the same run, even after
--                    a later wake, so a host whose response was lost can learn the outcome by asking again.
--   refused_pending  a message is queued or being pasted. The run stays active and the host delivers it.
--   ended            the session ended.
--   changed          the run is no longer the session's active run, or the session cannot sleep from its status.
create or replace function sleep_cloud_session(p_session_id uuid, p_workspace_id uuid, p_run_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session sessions%rowtype;
  v_run agent_runs%rowtype;
begin
  select * into v_session from sessions where id = p_session_id and workspace_id = p_workspace_id for update;
  if not found then
    return 'changed';
  end if;

  select * into v_run from agent_runs where id = p_run_id and session_id = p_session_id and workspace_id = p_workspace_id for update;
  if not found then
    return 'changed';
  end if;
  if v_run.sleep_committed_at is not null then
    return 'committed';
  end if;
  if v_session.status = 'ended' then
    return 'ended';
  end if;
  if v_run.status not in ('queued', 'preparing', 'running', 'validating', 'committing') then
    return 'changed';
  end if;
  if v_session.status not in ('starting', 'live', 'host_offline') then
    return 'changed';
  end if;
  if exists (select 1 from session_inputs where session_id = p_session_id and state in ('queued', 'delivering')) then
    return 'refused_pending';
  end if;

  update agent_runs set status = 'succeeded', completed_at = now(), sleep_committed_at = now() where id = p_run_id;
  update sessions set status = 'sleeping' where id = p_session_id;
  return 'committed';
end;
$$;

revoke all on function sleep_cloud_session(uuid, uuid, uuid) from public;
grant execute on function sleep_cloud_session(uuid, uuid, uuid) to service_role;
