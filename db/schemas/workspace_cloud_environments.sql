-- A workspace's cloud environment: what every sandbox that works for the workspace gets (cloud sessions, Home's
-- computer and routine runs). There is at most one, and it applies without being named.
-- `setup_script` runs in the sandbox without root before the agent starts. `allowed_destinations` are `host:port`
-- entries the restricted network also allows. Secrets are in workspace_cloud_secrets.
-- RLS is enabled with zero policies: only the service role reads it.
create table workspace_cloud_environments (
  workspace_id         uuid primary key references workspaces(id) on delete cascade,
  setup_script         text not null default '' check (length(setup_script) <= 65536),
  allowed_destinations text[] not null default '{}',
  updated_by_user_id   uuid references users(id) on delete set null,
  updated_at           timestamptz not null default now()
);

alter table workspace_cloud_environments enable row level security;

grant select, insert, update on table workspace_cloud_environments to service_role;
