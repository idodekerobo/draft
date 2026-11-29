-- Files a person adds to a message in a session. The bytes live in the private
-- session-attachments bucket (see db/storage/session-attachments.sql); a message links
-- to its files through input_id.
create table public.session_attachments (
  id               uuid primary key default gen_random_uuid(),
  session_id       uuid not null,
  workspace_id     uuid not null,
  uploader_user_id uuid not null references public.users(id) on delete cascade,
  -- Null until the message is sent. A row that stays null is an abandoned upload.
  input_id         uuid references public.session_inputs(id) on delete set null,
  name             text not null,
  -- The type the file's own bytes show. Null until the upload is checked.
  mime             text,
  size_bytes       bigint not null check (size_bytes > 0),
  storage_path     text not null,
  -- pending: the URL was issued. ready: the object arrived and its type was checked.
  status           text not null default 'pending' check (status in ('pending', 'ready')),
  created_at       timestamptz not null default now(),

  foreign key (session_id, workspace_id)
    references public.sessions(id, workspace_id) on delete cascade
);

create index session_attachments_session_created_idx on public.session_attachments (session_id, created_at);
create index session_attachments_input_idx on public.session_attachments (input_id) where input_id is not null;

alter table public.session_attachments enable row level security;
revoke all on public.session_attachments from anon, authenticated;
grant select, insert, update, delete on public.session_attachments to service_role;
