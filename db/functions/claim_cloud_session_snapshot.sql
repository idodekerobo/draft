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
