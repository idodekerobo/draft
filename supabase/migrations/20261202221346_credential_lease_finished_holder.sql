-- A lease whose holder is a run that has finished is free. A session's sleep, end or failure finishes its run, so the next
-- run can take the login without a release call on every path, and a crash between the finish and a release cannot hold it.
-- A holder that is not an agent run (a routine session's id) is not affected, and still frees on release or expiry.
create or replace function acquire_credential_lease(
  p_credential_id uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_ttl interval
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update credentials
  set checkpoint_revision = case when lease_run_id is not distinct from p_run_id then checkpoint_revision else 0 end,
      lease_run_id = p_run_id,
      lease_expires_at = now() + p_ttl
  where id = p_credential_id
    and workspace_id = p_workspace_id
    and status = 'active'
    and (
      lease_run_id is null
      or lease_run_id = p_run_id
      or lease_expires_at < now()
      or exists (
        select 1 from agent_runs r
        where r.id = credentials.lease_run_id
          and r.status not in ('queued', 'preparing', 'running', 'validating', 'committing')
      )
    );

  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
