-- Keeps a login that a harness refreshed during a run. Only the run that holds the credential's lease may write, and only
-- with a revision newer than the one kept, so a late or repeated write cannot replace a newer login.
-- Returns 'saved' or 'stale'. Stale: the run does not hold the lease (it ended, expired and was taken, or the login was
-- re-saved), the credential is not active, or a checkpoint with this revision or a newer one is already kept.
create or replace function save_refreshed_credential(
  p_credential_id uuid,
  p_workspace_id uuid,
  p_run_id uuid,
  p_revision integer,
  p_encrypted_payload bytea,
  p_key_version text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update credentials
  set encrypted_payload = p_encrypted_payload,
      encryption_key_version = p_key_version,
      checkpoint_revision = p_revision,
      updated_at = now()
  where id = p_credential_id
    and workspace_id = p_workspace_id
    and status = 'active'
    and lease_run_id = p_run_id
    and checkpoint_revision < p_revision;

  get diagnostics v_count = row_count;
  return case when v_count = 1 then 'saved' else 'stale' end;
end;
$$;

revoke all on function save_refreshed_credential(uuid, uuid, uuid, integer, bytea, text) from public, anon, authenticated;
grant execute on function save_refreshed_credential(uuid, uuid, uuid, integer, bytea, text) to service_role;
