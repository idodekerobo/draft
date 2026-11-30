-- A saved request by one session to be told when another session's reply to a message is done.
create table session_watches (
  id                 uuid primary key default gen_random_uuid(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  watcher_session_id uuid not null references sessions(id) on delete cascade,
  target_session_id  uuid not null references sessions(id) on delete cascade,
  target_input_id    uuid not null references session_inputs(id) on delete cascade,
  status             text not null default 'active' check (status in ('active', 'delivered', 'cancelled')),
  result             jsonb,
  delivered_input_id uuid references session_inputs(id) on delete set null,
  created_by_run_id  uuid references agent_runs(id) on delete set null,
  created_at         timestamptz not null default now(),
  settled_at         timestamptz
);

create index session_watches_active_idx on session_watches (target_session_id) where status = 'active';
create unique index session_watches_once_idx on session_watches (watcher_session_id, target_input_id) where status = 'active';

alter table session_watches enable row level security;
grant select, insert, update, delete on table session_watches to service_role;
