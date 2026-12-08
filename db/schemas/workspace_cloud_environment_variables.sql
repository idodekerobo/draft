-- The env vars of a Workspace Cloud Environment. A value is encrypted with the credential key (see
-- backend/src/credentials/crypto.ts) and is never returned by a tool: only a cloud session that uses the environment
-- gets it, in its sandbox.
-- RLS is enabled with zero policies: only the service role reads it. Do not add an `authenticated` select policy here.
create table workspace_cloud_environment_variables (
  id                     uuid primary key default gen_random_uuid(),
  workspace_id           uuid not null,
  cloud_environment_id   uuid not null,
  name                   text not null check (name ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
  encrypted_value        bytea not null,
  encryption_key_version text not null,
  updated_by_user_id     uuid references users(id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),

  unique (cloud_environment_id, name),
  foreign key (cloud_environment_id, workspace_id)
    references workspace_cloud_environments(id, workspace_id) on delete cascade
);

alter table workspace_cloud_environment_variables enable row level security;

grant select, insert, update, delete on table workspace_cloud_environment_variables to service_role;
