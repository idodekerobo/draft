-- A Workspace Cloud Environment: what a workspace's cloud sessions may reach and, later, the image they boot. A session
-- uses one only when its start names it. Every member of the workspace may read and edit it; its variable values are
-- in workspace_cloud_environment_variables.
-- RLS is enabled with zero policies: only the service role reads it, through the cloud.environments tools.
-- `allowed_destinations` are `host:port` entries the sandbox's restricted network also allows.
-- `image_dockerfile` and the `image_*` columns are saved only: nothing builds or boots them yet.
-- A deleted environment is kept (deleted_at), so a session that used it fails clearly instead of losing it.
create table workspace_cloud_environments (
  id                   uuid primary key default gen_random_uuid(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  name                 text not null check (name ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  allowed_destinations text[] not null default '{}',
  image_dockerfile     text check (length(image_dockerfile) <= 65536),
  image_ref            text,
  image_build_status   text check (image_build_status in ('pending', 'building', 'ready', 'failed')),
  image_build_error    text,
  created_by_user_id   uuid references users(id) on delete set null,
  updated_by_user_id   uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  deleted_at           timestamptz,

  unique (id, workspace_id)
);

create unique index workspace_cloud_environments_name_idx
  on workspace_cloud_environments (workspace_id, name) where deleted_at is null;

alter table workspace_cloud_environments enable row level security;

grant select, insert, update on table workspace_cloud_environments to service_role;
