-- Ends an idle sleeping cloud session so its volume can be destroyed. Refused while a message waits for it, or when it
-- had an event since the caller's cutoff. Input inserts lock the session row FOR SHARE, so this update and an insert
-- are ordered.
create or replace function claim_idle_cloud_session_expiry(p_session_id uuid, p_workspace_id uuid, p_cutoff timestamptz)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update sessions s
  set status = 'ended', end_reason = 'expired', ended_at = now()
  where s.id = p_session_id and s.workspace_id = p_workspace_id
    and s.status = 'sleeping'
    and s.last_event_at < p_cutoff
    and not exists (select 1 from session_inputs i where i.session_id = s.id and i.state in ('queued', 'delivering'));

  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function claim_idle_cloud_session_expiry(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function claim_idle_cloud_session_expiry(uuid, uuid, timestamptz) to service_role;
