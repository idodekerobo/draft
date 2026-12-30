-- In a DM or group chat, a row means the person may read the room. In a channel, a row only holds how far the person has
-- read, and never gives access.
create table public.room_members (
  id                uuid primary key default gen_random_uuid(),
  room_id           uuid not null,
  workspace_id      uuid not null,
  user_id           uuid not null references public.users(id) on delete cascade,
  seen_through_seq  bigint not null default 0,
  -- How far the person has read each thread they opened: { "<root message id>": seq }.
  threads_seen      jsonb not null default '{}'::jsonb,
  -- This person's push choice for this room. Null follows their users.push_settings.
  notify_level      text check (notify_level in ('all', 'mentions', 'mute')),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  unique (room_id, user_id),
  foreign key (room_id, workspace_id) references public.rooms(id, workspace_id) on delete cascade
);

create index room_members_user_idx on public.room_members (user_id, workspace_id);

alter table public.room_members enable row level security;
revoke all on public.room_members from anon, authenticated;
grant select, insert, update, delete on public.room_members to service_role;
