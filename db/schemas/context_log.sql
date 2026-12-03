-- One row for each document a context write changes: who changed it, why, and what was removed and added.
-- Append-only, like workspace_events. commit_context_write inserts the rows with the version (see db/functions/commit_context_write.sql).
-- Versions from before this table have no rows; history falls back to context_document_history for them.
create table context_log (
  id                 uuid primary key default gen_random_uuid(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  context_version_id uuid not null,
  path               text not null,
  dimension          text generated always as (split_part(path, '/', 1)) stored,
  -- 'created' or 'edited'. The code checks the values.
  type               text not null,
  actor_kind         text not null check (actor_kind in ('person', 'agent', 'system')),
  actor_person_id    uuid,
  agent_run_id       uuid,
  reason             text not null,
  removed_text       text not null default '',
  added_text         text not null default '',
  -- True when removed_text or added_text was cut at the server's limit.
  truncated          boolean not null default false,
  words_before       integer not null,
  words_after        integer not null,
  created_at         timestamptz not null default now(),
  foreign key (context_version_id, workspace_id) references workspace_context_versions(id, workspace_id) on delete restrict,
  foreign key (agent_run_id, workspace_id) references agent_runs(id, workspace_id) on delete set null (agent_run_id),
  foreign key (actor_person_id, workspace_id) references people(id, workspace_id) on delete set null (actor_person_id)
);
create index context_log_path_idx on context_log (workspace_id, path, created_at desc);
create index context_log_dimension_idx on context_log (workspace_id, dimension, created_at desc);
create index context_log_version_idx on context_log (context_version_id);
create index context_log_search_idx on context_log using gin (to_tsvector('english', reason || ' ' || removed_text || ' ' || added_text));

alter table context_log enable row level security;

-- The team's members may read the log. Which documents a caller may see is decided in the tool (canSeeContextPath).
create policy context_log_select on context_log
  for select to authenticated
  using (
    exists (
      select 1 from workspaces w
      where w.id = context_log.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
  );

grant select on table context_log to authenticated;
grant select, insert on table context_log to service_role;
