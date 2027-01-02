-- A workspace's secrets, injected into its sandboxes as env vars. A value is encrypted with the credential key (see
-- backend/src/credentials/crypto.ts). A member can reveal it in Settings; no agent tool returns it.
-- RLS is enabled with zero policies: only the service role reads it. Do not add an `authenticated` select policy here.
create table workspace_cloud_secrets (
  workspace_id           uuid not null references workspaces(id) on delete cascade,
  name                   text not null check (name ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
  encrypted_value        bytea not null,
  encryption_key_version text not null,
  updated_by_user_id     uuid references users(id) on delete set null,
  updated_at             timestamptz not null default now(),
  id                     uuid not null default gen_random_uuid() unique,

  primary key (workspace_id, name)
);

alter table workspace_cloud_secrets enable row level security;

grant select, insert, update, delete on table workspace_cloud_secrets to service_role;
