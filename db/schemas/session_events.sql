create table session_events (
  session_id    uuid not null,
  workspace_id  uuid not null,
  seq           bigint not null,
  source_id     text not null,
  kind          text not null check (kind in ('user_message', 'assistant_text', 'tool_use', 'tool_result', 'thinking', 'session_note',
                                    'permission_request', 'permission_resolved', 'turn_settled')),
  payload       jsonb not null default '{}',
  created_at    timestamptz not null default now(),

  primary key (session_id, seq),
  unique (session_id, source_id),
  foreign key (session_id, workspace_id)
    references sessions(id, workspace_id) on delete cascade
);

alter table session_events enable row level security;

create policy session_events_select on session_events
  for select to authenticated
  using (
    exists (
      select 1 from workspaces w
      where w.id = session_events.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
    and exists (
      select 1 from sessions s
      where s.id = session_events.session_id
        and s.workspace_id = session_events.workspace_id
        and (not s.is_home or s.owner_user_id = auth.uid())
    )
  );

grant select on table session_events to authenticated;
grant select on table session_events to service_role;

-- Signals the session and workspace topics (see db/functions/signal_session_events.sql).
create trigger session_events_signal
  after insert on session_events
  referencing new table as new_rows
  for each statement execute function signal_session_events();

create index session_events_scope_seq_idx on session_events (session_id, (nullif(payload->>'agent_id', '')), seq);
create index session_events_tool_idx on session_events (session_id, (payload->>'tool_use_id'), seq) where kind in ('tool_use', 'tool_result');
create index session_events_permission_idx on session_events (session_id, (payload->>'requestId'), seq) where kind in ('permission_request', 'permission_resolved');
create index session_events_kind_seq_idx on session_events (session_id, kind, seq);
