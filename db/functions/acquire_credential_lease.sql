-- Takes the lease on a credential for p_run_id when no other run holds it. Returns false when another
-- run does, or when the credential is not active. The same run can take it again, which renews it.
-- The lease ends on release or when it expires, so a crashed run cannot hold it for ever. It is also free when its holder is
-- an agent run that has finished, so a sleep, end or failure frees the login without a release call.
-- A run that takes over starts at checkpoint revision 0; the same run renewing keeps its revision.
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

revoke all on function acquire_credential_lease(uuid, uuid, uuid, interval) from public, anon, authenticated;
grant execute on function acquire_credential_lease(uuid, uuid, uuid, interval) to service_role;
