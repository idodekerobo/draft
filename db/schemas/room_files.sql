-- Images, files and videos in a room. The bytes live in the private room-files bucket (see db/storage/room-files.sql).
-- A short is a video file whose metadata has type 'short', title, summary, script, durationSeconds, coverPath and sources.
create table public.room_files (
  id                uuid primary key default gen_random_uuid(),
  room_id           uuid not null,
  workspace_id      uuid not null,
  -- Null until the message is sent. A row that stays null is an abandoned upload.
  message_id        uuid,
  -- The place of the file in its message.
  position          smallint not null default 0,
  uploader_user_id  uuid references public.users(id) on delete cascade,
  agent_run_id      uuid,
  name              text not null,
  -- The type the file's own bytes show. Null until the upload is checked.
  mime              text,
  size_bytes        bigint not null check (size_bytes > 0),
  storage_path      text not null,
  -- pending: the upload link was issued. ready: the object arrived and its type was checked.
  status            text not null default 'pending' check (status in ('pending', 'ready')),
  metadata          jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),

  foreign key (room_id, workspace_id) references public.rooms(id, workspace_id) on delete cascade,
  foreign key (message_id, room_id) references public.room_messages(id, room_id) on delete cascade,
  foreign key (agent_run_id, workspace_id) references public.agent_runs(id, workspace_id) on delete cascade,
  check (uploader_user_id is not null or agent_run_id is not null)
);

create index room_files_message_idx on public.room_files (message_id) where message_id is not null;
create index room_files_unsent_idx on public.room_files (created_at) where message_id is null;

alter table public.room_files enable row level security;
revoke all on public.room_files from anon, authenticated;
grant select, insert, update, delete on public.room_files to service_role;
