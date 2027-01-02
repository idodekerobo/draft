-- The history of a cloud environment. Each row keeps what the script and destinations were before the change, so a
-- bad edit (an agent's above all) can be seen and undone. Secret changes record names only, never values.
-- RLS is enabled with zero policies: only the service role reads it.
create table workspace_cloud_environment_changes (
  id                    uuid primary key default gen_random_uuid(),
  workspace_id          uuid not null references workspaces(id) on delete cascade,
  changed_by_user_id    uuid references users(id) on delete set null,
  by_agent              boolean not null,
  summary               text not null,
  previous_setup_script text,
  previous_destinations text[],
  created_at            timestamptz not null default now()
);

create index workspace_cloud_environment_changes_recent_idx
  on workspace_cloud_environment_changes (workspace_id, created_at desc);

alter table workspace_cloud_environment_changes enable row level security;

grant select, insert on table workspace_cloud_environment_changes to service_role;
