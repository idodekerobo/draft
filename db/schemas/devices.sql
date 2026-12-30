-- An iPhone that receives push notifications. A token names one install of one app, so it has one owner: registering it
-- again moves it to the current person. The desktop app needs no row: it listens on the person's live topic.
create table public.devices (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references public.users(id) on delete cascade,
  platform          text not null check (platform in ('ios')),
  token             text not null unique,
  -- The app's bundle id. Apple needs it as the topic of every push.
  app_id            text not null,
  apns_environment  text not null check (apns_environment in ('sandbox', 'production')),
  created_at        timestamptz not null default now(),
  last_seen_at      timestamptz not null default now()
);

create index devices_user_idx on public.devices (user_id);

alter table public.devices enable row level security;
revoke all on public.devices from anon, authenticated;
grant select, insert, update, delete on public.devices to service_role;
