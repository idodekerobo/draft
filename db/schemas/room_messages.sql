-- One message in a room. Written only by post_room_message and edit_room_message.
create table public.room_messages (
  -- Made by the app, so a retried send finds the first message.
  id              uuid primary key,
  room_id         uuid not null,
  workspace_id    uuid not null,
  -- The order in the room. Never changes.
  seq             bigint not null,
  -- Moves up on every insert and edit in the room, so an app that was away can ask for everything that changed.
  change_seq      bigint not null,
  author_kind     text not null check (author_kind in ('person', 'agent')),
  -- person: who wrote it. agent: who the agent acted for, or null.
  author_user_id  uuid references public.users(id) on delete set null,
  agent_run_id    uuid,
  -- The top-level message this one replies to. A reply cannot have replies.
  thread_root_id  uuid,
  body            text not null check (char_length(body) <= 20000),
  -- Optional extras, read whole. Anything that is filtered on or decides access gets its own column.
  metadata        jsonb not null default '{}'::jsonb,
  -- Picked in the app, never read from the text. Only people who could read the room when it was saved.
  mentioned_user_ids uuid[] not null default '{}',
  -- [{"emoji","userIds","agentUserIds"}] in the order first used. Written only by set_room_message_reaction.
  reactions       jsonb not null default '[]'::jsonb,
  -- change_seq of the post or the last text edit. Reactions move change_seq only, so they rebuild no context.
  content_change_seq bigint not null default 0,
  created_at      timestamptz not null default now(),
  edited_at       timestamptz,
  deleted_at      timestamptz,

  unique (room_id, seq),
  unique (id, room_id),
  unique (id, workspace_id),
  foreign key (room_id, workspace_id) references public.rooms(id, workspace_id) on delete cascade,
  foreign key (thread_root_id, room_id) references public.room_messages(id, room_id) on delete cascade,
  foreign key (agent_run_id, workspace_id) references public.agent_runs(id, workspace_id) on delete set null (agent_run_id),
  check (author_kind = 'agent' or agent_run_id is null)
);

create index room_messages_changes_idx on public.room_messages (room_id, change_seq);
create index room_messages_top_level_idx on public.room_messages (room_id, seq desc) where thread_root_id is null;
create index room_messages_thread_idx on public.room_messages (thread_root_id, seq) where thread_root_id is not null;
create index room_messages_run_idx on public.room_messages (agent_run_id) where agent_run_id is not null;

alter table public.room_messages enable row level security;
revoke all on public.room_messages from anon, authenticated;
grant select, insert, update, delete on public.room_messages to service_role;
