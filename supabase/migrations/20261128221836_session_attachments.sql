-- Files a person adds to a message in a session. The bytes live in the private
-- session-attachments bucket; a message links to its files through input_id.

-- Private. The backend hands out signed upload and download URLs, so there is no
-- authenticated read or write path.
--
-- Object key convention:
--   <workspace_id>/<session_id>/<attachment_id>/<sanitized name>
--
-- The bucket caps each file at 30 MB (31457280 bytes), the same number as
-- MAX_ATTACHMENT_BYTES in core/src/live-sessions.ts.
insert into storage.buckets (id, name, public, file_size_limit)
values ('session-attachments', 'session-attachments', false, 31457280)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit;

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

-- A message names its files in payload.attachment_ids, in the order they were added. When the
-- input row is inserted, this links those files to it in the same transaction, so a message
-- never exists without them. A bad id makes the insert fail, and the caller sees the error text.
-- The limit of 5 is MAX_ATTACHMENTS_PER_MESSAGE in core/src/live-sessions.ts. It lives on the
-- insert, not in create_session_input, so it holds whichever way an input is created.
create function public.link_session_input_attachments()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_found int;
  v_ready int;
begin
  if jsonb_typeof(new.payload->'attachment_ids') is distinct from 'array' then
    raise exception 'attachment_not_found';
  end if;

  select coalesce(array_agg(t.id::uuid order by t.ord), '{}') into v_ids
  from jsonb_array_elements_text(new.payload->'attachment_ids') with ordinality as t(id, ord);

  if cardinality(v_ids) > 5 then
    raise exception 'too_many_attachments';
  end if;
  if cardinality(v_ids) = 0
     or cardinality(array(select distinct unnest(v_ids))) <> cardinality(v_ids) then
    raise exception 'attachment_not_found';
  end if;

  -- Lock the files so two messages cannot claim the same one.
  select count(*), count(*) filter (where status = 'ready') into v_found, v_ready
  from (
    select status from session_attachments
    where id = any(v_ids)
      and session_id = new.session_id
      and workspace_id = new.workspace_id
      and uploader_user_id = new.author_user_id
      and input_id is null
    for update
  ) claimed;
  if v_found <> cardinality(v_ids) then
    raise exception 'attachment_not_found';
  end if;
  if v_ready <> v_found then
    raise exception 'attachment_not_ready';
  end if;

  update session_attachments set input_id = new.id where id = any(v_ids);
  return new;
end;
$$;

revoke all on function public.link_session_input_attachments() from public;

create trigger session_inputs_link_attachments
  after insert on public.session_inputs
  for each row
  when (new.kind = 'message' and new.payload ? 'attachment_ids')
  execute function public.link_session_input_attachments();
