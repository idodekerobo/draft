-- Room webhooks: secret addresses that let an outside server post into one channel.

-- One row per webhook. The backend shows the secret once, when the webhook is made, and keeps only its SHA-256 hash.
-- Only the backend reads and writes this table.
create table public.room_webhooks (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null,
  room_id             uuid not null,
  -- Shown as the author of the messages this webhook posts.
  name                text not null check (char_length(btrim(name)) between 1 and 80),
  secret_hash         text not null,
  created_by_user_id  uuid references public.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  last_used_at        timestamptz,
  revoked_at          timestamptz,

  foreign key (room_id, workspace_id) references public.rooms(id, workspace_id) on delete cascade
);

create index room_webhooks_room_idx on public.room_webhooks (room_id);

alter table public.room_webhooks enable row level security;
revoke all on public.room_webhooks from anon, authenticated;
grant select, insert, update, delete on public.room_webhooks to service_role;
