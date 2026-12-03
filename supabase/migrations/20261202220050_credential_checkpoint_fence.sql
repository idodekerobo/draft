-- A refreshed login is written back only by the run that holds the credential's lease, and only if its checkpoint is
-- newer than the last one kept. A late or repeated write from an earlier run, or an older checkpoint of the same run,
-- cannot replace a newer login.
alter table credentials add column checkpoint_revision integer not null default 0;

-- A run that takes over the lease starts at revision 0. The same run renewing keeps its revision.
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
    and (lease_run_id is null or lease_run_id = p_run_id or lease_expires_at < now());

  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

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

revoke all on function save_refreshed_credential(uuid, uuid, uuid, integer, bytea, text) from public;
grant execute on function save_refreshed_credential(uuid, uuid, uuid, integer, bytea, text) to service_role;

-- A re-save clears the lease, so the old run's checkpoints turn stale. The revision restarts for the next holder.
create or replace function save_harness_credential(
  p_workspace_id uuid,
  p_provider text,
  p_encrypted_payload bytea,
  p_key_version text,
  p_user_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  if p_provider not in ('claude_code', 'codex_chatgpt_auth') then
    raise exception 'unsupported harness provider %', p_provider;
  end if;

  insert into credentials (workspace_id, provider, encrypted_payload, encryption_key_version, status, created_by_user_id)
  values (p_workspace_id, p_provider, p_encrypted_payload, p_key_version, 'active', p_user_id)
  on conflict (workspace_id, provider) where provider in ('claude_code', 'codex_chatgpt_auth')
  do update set
    encrypted_payload = excluded.encrypted_payload,
    encryption_key_version = excluded.encryption_key_version,
    status = 'active',
    lease_run_id = null,
    lease_expires_at = null,
    checkpoint_revision = 0,
    created_by_user_id = excluded.created_by_user_id,
    updated_at = now()
  returning id into v_id;

  return v_id;
end;
$$;
