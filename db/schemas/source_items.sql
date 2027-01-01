create table source_items (
  id                          uuid primary key default gen_random_uuid(),
  workspace_id                uuid not null references workspaces(id) on delete cascade,
  connection_id               uuid not null,
  item_type                   text not null
                                 check (item_type in ('meeting_transcript', 'meeting_notes', 'message', 'coding_session', 'document', 'provider_event')),
  external_id                  text not null,
  external_version             text not null,
  lifecycle_status             text not null default 'received'
                                 check (lifecycle_status in ('received', 'normalized', 'active', 'superseded', 'deleted', 'quarantined')),
  representation_kind          text not null default 'unknown'
                                 check (representation_kind in ('summary', 'source', 'mixed', 'unknown')),
  occurred_at                  timestamptz not null,
  source_time_start            timestamptz,
  source_time_end              timestamptz,
  received_at                  timestamptz not null default now(),
  normalized_at                timestamptz,
  content_markdown             text,
  -- Stored so search does not rebuild it for every row on every call.
  search_vector                tsvector generated always as (to_tsvector('english', coalesce(content_markdown, ''))) stored,
  content_hash                 text check (content_hash is null or content_hash ~ '^[0-9a-f]{64}$'),
  metadata_json                jsonb not null default '{}',
  sanitized_raw_json           jsonb,
  supersedes_source_item_id    uuid,
  captured_session_id          uuid,
  -- Snapshotted at ingest, not a live join to
  -- connections.connected_by_user_id (that FK is nullable and
  -- cleared on user deletion). Only multi-account providers (fireflies)
  -- set visibility='private' today; every other provider stays 'shared'
  -- (workspace-wide), matching the pre-existing, unscoped read behavior.
  visibility                   text not null default 'shared'
                                 check (visibility in ('private', 'shared')),
  owner_user_id                uuid references users(id) on delete set null,
  created_at                   timestamptz not null default now(),
  updated_at                   timestamptz not null default now(),

  unique (connection_id, external_id, external_version),
  unique (id, workspace_id),
  foreign key (connection_id, workspace_id)
    references connections(id, workspace_id) on delete cascade,
  foreign key (supersedes_source_item_id, workspace_id)
    references source_items(id, workspace_id) on delete restrict,
  foreign key (captured_session_id, workspace_id)
    references captured_sessions(id, workspace_id) on delete restrict,
  check (source_time_start is null or source_time_end is null or source_time_start <= source_time_end),
  check (
    lifecycle_status not in ('normalized', 'active', 'superseded')
    or (content_markdown is not null and content_hash is not null)
  )
);

create index source_items_content_markdown_gin_idx
  on source_items using gin (to_tsvector('english', content_markdown));

create index source_items_search_vector_gin_idx
  on source_items using gin (search_vector);

create index source_items_captured_session_idx
  on source_items (workspace_id, captured_session_id)
  where captured_session_id is not null;

alter table source_items enable row level security;

-- Defense-in-depth only -- the primary enforcement for the app's own reads
-- (sessions.ts/sessions-search.ts) is the app-level filter, since those
-- routes use serviceClient and bypass RLS entirely. This protects any
-- future code path that reads via the user's own client.
create policy source_items_select on source_items
  for select to authenticated
  using (
    exists (
      select 1 from workspaces w
      where w.id = source_items.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
    and (source_items.visibility = 'shared' or source_items.owner_user_id = auth.uid())
  );

grant select on table source_items to authenticated;
grant select, insert, update on table source_items to service_role;
