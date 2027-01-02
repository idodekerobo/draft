-- apt packages Draft installs in a workspace's sandboxes. Names only: nothing here is run as a script.
alter table workspace_cloud_environments add column system_packages text[] not null default '{}';
alter table workspace_cloud_environment_changes add column previous_packages text[];
