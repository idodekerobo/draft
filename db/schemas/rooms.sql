-- A room is a place where people and agents talk. Only the backend reads and writes these tables.
-- kind 'channel': everyone in the workspace may read it. Access never comes from room_members.
-- kind 'dm': only the people in room_members may read it. Two people is a DM (dm_key is set); three or more is a group chat.
-- room_reader_ids() is the one place that decides who may read a room.
create table public.rooms (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references public.workspaces(id) on delete cascade,
  kind                text not null check (kind in ('channel', 'dm')),
  name                text check (char_length(name) between 1 and 80),
  -- The two user ids of a one-to-one DM, sorted and joined with ':'. Null for channels and group chats.
  dm_key              text,
  created_by_user_id  uuid references public.users(id) on delete set null,
  -- The highest seq and change_seq given out in this room. post_room_message and edit_room_message move them under a row lock.
  last_seq            bigint not null default 0,
  last_change_seq     bigint not null default 0,
  -- The change_seq up to which the company context has read this room. Never moves for a one-to-one DM.
  sourced_through_change_seq bigint not null default 0,
  archived_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),

  unique (id, workspace_id),
  unique (workspace_id, dm_key),
  check (kind = 'dm' or (dm_key is null and name is not null)),
  check (kind = 'channel' or dm_key is not null or name is not null)
);

create unique index rooms_channel_name_idx on public.rooms (workspace_id, lower(name)) where kind = 'channel' and archived_at is null;

alter table public.rooms enable row level security;
revoke all on public.rooms from anon, authenticated;
grant select, insert, update, delete on public.rooms to service_role;
