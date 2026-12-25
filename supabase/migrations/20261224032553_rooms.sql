-- Rooms: channels, DMs and group chats, with messages, files and read positions.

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
  -- How far the company context has read this room.
  sourced_through_seq bigint not null default 0,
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
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  unique (room_id, user_id),
  foreign key (room_id, workspace_id) references public.rooms(id, workspace_id) on delete cascade
);

create index room_members_user_idx on public.room_members (user_id, workspace_id);

alter table public.room_members enable row level security;
revoke all on public.room_members from anon, authenticated;
grant select, insert, update, delete on public.room_members to service_role;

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

-- Private. Holds the files people and agents add to messages in a room. The backend hands out
-- signed upload and download URLs, so there is no authenticated read or write path.
--
-- Object key convention:
--   <workspace_id>/<room_id>/<file_id>/<sanitized name>
--
-- The bucket caps each file at 50 MB (52428800 bytes), the same number as
-- MAX_ROOM_FILE_BYTES in core/src/rooms.ts.
insert into storage.buckets (id, name, public, file_size_limit)
values ('room-files', 'room-files', false, 52428800)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit;

-- Who may read a room. The API, file links and live updates all use this and nothing else.
-- A channel: everyone in the workspace. A DM or group chat: its members who are still in the workspace.
create or replace function room_reader_ids(p_room_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select u.id
  from public.rooms r
  join public.workspaces w on w.id = r.workspace_id and w.access_mode = 'team_default'
  join public.users u on u.primary_team_id = w.team_id and u.organization_id = w.organization_id and u.status <> 'disabled'
  where r.id = p_room_id
    and (
      r.kind = 'channel'
      or exists (select 1 from public.room_members m where m.room_id = r.id and m.user_id = u.id)
    )
$$;

revoke all on function room_reader_ids(uuid) from public, anon, authenticated;
grant execute on function room_reader_ids(uuid) to service_role;

-- A message as the apps receive it, from the API and from live updates. File storage paths stay out.
create or replace function room_message_json(p_message public.room_messages)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_message.id,
    'roomId', p_message.room_id,
    'seq', p_message.seq,
    'changeSeq', p_message.change_seq,
    'authorKind', p_message.author_kind,
    'authorUserId', p_message.author_user_id,
    'agentRunId', p_message.agent_run_id,
    'threadRootId', p_message.thread_root_id,
    'body', p_message.body,
    'metadata', p_message.metadata,
    'createdAt', p_message.created_at,
    'editedAt', p_message.edited_at,
    'files', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'name', f.name, 'mime', f.mime, 'sizeBytes', f.size_bytes,
        'metadata', (f.metadata - 'coverPath') || case when f.metadata ? 'coverPath' then '{"hasCover": true}'::jsonb else '{}'::jsonb end
      ) order by f.position)
      from public.room_files f where f.message_id = p_message.id
    ), '[]'::jsonb)
  )
$$;

revoke all on function room_message_json(public.room_messages) from public, anon, authenticated;
grant execute on function room_message_json(public.room_messages) to service_role;

-- Sends one event to the private topic of every person who may read the room.
create or replace function broadcast_to_room(p_room_id uuid, p_event text, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.broadcast_signal('signals:user:' || reader, p_event, p_payload)
  from public.room_reader_ids(p_room_id) as reader;
end;
$$;

revoke all on function broadcast_to_room(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function broadcast_to_room(uuid, text, jsonb) to service_role;

-- Makes a channel, a DM or a group chat. p_member_ids is who the creator picked, and is ignored for a channel.
-- Asking for a DM that exists returns it. Returns { id, created }.
create or replace function create_room(
  p_workspace_id uuid,
  p_kind text,
  p_name text,
  p_created_by uuid,
  p_member_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := nullif(btrim(p_name), '');
  v_members uuid[];
  v_key text;
  v_id uuid;
begin
  if p_kind = 'dm' then
    select array_agg(distinct m order by m) into v_members from unnest(p_member_ids || p_created_by) as m;
    if cardinality(v_members) < 2 then raise exception 'members_required'; end if;
    if exists (
      select 1 from unnest(v_members) as m
      where not exists (
        select 1 from public.workspaces w
        join public.users u on u.primary_team_id = w.team_id and u.organization_id = w.organization_id and u.status <> 'disabled'
        where w.id = p_workspace_id and u.id = m
      )
    ) then
      raise exception 'member_not_found';
    end if;
    if cardinality(v_members) = 2 then
      v_key := v_members[1]::text || ':' || v_members[2]::text;
      v_name := null;
    elsif v_name is null then
      raise exception 'name_required';
    end if;
  elsif v_name is null then
    raise exception 'name_required';
  end if;

  begin
    insert into public.rooms (workspace_id, kind, name, dm_key, created_by_user_id)
    values (p_workspace_id, p_kind, v_name, v_key, p_created_by)
    returning id into v_id;
  exception when unique_violation then
    if v_key is null then raise exception 'name_taken'; end if;
    select id into v_id from public.rooms where workspace_id = p_workspace_id and dm_key = v_key;
    return jsonb_build_object('id', v_id, 'created', false);
  end;

  if p_kind = 'dm' then
    insert into public.room_members (room_id, workspace_id, user_id)
    select v_id, p_workspace_id, m from unnest(v_members) as m;
  end if;

  perform public.broadcast_to_room(v_id, 'room.created', jsonb_build_object('roomId', v_id));
  return jsonb_build_object('id', v_id, 'created', true);
end;
$$;

revoke all on function create_room(uuid, text, text, uuid, uuid[]) from public, anon, authenticated;
grant execute on function create_room(uuid, text, text, uuid, uuid[]) to service_role;

-- Posts one message and links its files, in one transaction. The room row is locked, so messages get their seq one at a time.
-- Sending the same id again from the same author returns the first message. The caller checks access first, except that a
-- person or an agent's owner must be a reader of the room.
create or replace function post_room_message(
  p_id uuid,
  p_room_id uuid,
  p_workspace_id uuid,
  p_author_kind text,
  p_author_user_id uuid,
  p_agent_run_id uuid default null,
  p_thread_root_id uuid default null,
  p_body text default '',
  p_metadata jsonb default '{}'::jsonb,
  p_file_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms;
  v_message public.room_messages;
  v_json jsonb;
  v_claimed int;
  v_ready int;
begin
  select * into v_room from public.rooms where id = p_room_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'room_not_found'; end if;

  if p_author_user_id is not null and not exists (select 1 from public.room_reader_ids(p_room_id) r where r = p_author_user_id) then
    raise exception 'room_not_found';
  end if;
  -- An agent that acts for no one may post only where the whole workspace can read.
  if p_author_user_id is null and (p_author_kind <> 'agent' or v_room.kind <> 'channel') then raise exception 'room_not_found'; end if;

  select * into v_message from public.room_messages where id = p_id;
  if found then
    if v_message.room_id <> p_room_id
       or v_message.author_kind <> p_author_kind
       or v_message.author_user_id is distinct from p_author_user_id
       or v_message.agent_run_id is distinct from p_agent_run_id then
      raise exception 'message_id_taken';
    end if;
    return public.room_message_json(v_message);
  end if;

  if v_room.archived_at is not null then raise exception 'room_archived'; end if;
  if btrim(p_body) = '' and cardinality(p_file_ids) = 0 then raise exception 'message_empty'; end if;
  if cardinality(p_file_ids) > 10 then raise exception 'too_many_files'; end if;
  if p_thread_root_id is not null and not exists (
    select 1 from public.room_messages m
    where m.id = p_thread_root_id and m.room_id = p_room_id and m.thread_root_id is null and m.deleted_at is null
  ) then
    raise exception 'thread_not_found';
  end if;

  update public.rooms set last_seq = last_seq + 1, last_change_seq = last_change_seq + 1, updated_at = now()
  where id = p_room_id returning * into v_room;

  insert into public.room_messages (id, room_id, workspace_id, seq, change_seq, author_kind, author_user_id, agent_run_id, thread_root_id, body, metadata)
  values (p_id, p_room_id, p_workspace_id, v_room.last_seq, v_room.last_change_seq, p_author_kind, p_author_user_id, p_agent_run_id, p_thread_root_id, p_body, coalesce(p_metadata, '{}'::jsonb))
  returning * into v_message;

  if cardinality(p_file_ids) > 0 then
    -- Only the uploader's own unsent files in this room. The lock stops two messages from claiming the same file.
    select count(*), count(*) filter (where status = 'ready') into v_claimed, v_ready
    from (
      select f.status from public.room_files f
      where f.id = any(p_file_ids) and f.room_id = p_room_id and f.message_id is null
        and case when p_agent_run_id is null then f.agent_run_id is null and f.uploader_user_id = p_author_user_id
                 else f.agent_run_id = p_agent_run_id end
      for update
    ) claimed;
    if v_claimed <> cardinality(p_file_ids) then raise exception 'file_not_found'; end if;
    if v_ready <> v_claimed then raise exception 'file_not_ready'; end if;
    update public.room_files f set message_id = p_id, position = picked.ord
    from unnest(p_file_ids) with ordinality as picked(id, ord)
    where f.id = picked.id;
  end if;

  v_json := public.room_message_json(v_message);
  perform public.broadcast_to_room(p_room_id, 'room.message', v_json);
  return v_json;
end;
$$;

revoke all on function post_room_message(uuid, uuid, uuid, text, uuid, uuid, uuid, text, jsonb, uuid[]) from public, anon, authenticated;
grant execute on function post_room_message(uuid, uuid, uuid, text, uuid, uuid, uuid, text, jsonb, uuid[]) to service_role;

-- Changes the text of a person's own message. Its place and the unread count stay the same; change_seq moves, so every app
-- picks the edit up. The old text is not kept.
create or replace function edit_room_message(p_message_id uuid, p_room_id uuid, p_user_id uuid, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message public.room_messages;
  v_change bigint;
  v_json jsonb;
begin
  -- The room is locked first, in the same order as post_room_message, so the two cannot deadlock.
  perform 1 from public.rooms where id = p_room_id for update;
  if not found or not exists (select 1 from public.room_reader_ids(p_room_id) r where r = p_user_id) then
    raise exception 'message_not_found';
  end if;
  select * into v_message from public.room_messages
  where id = p_message_id and room_id = p_room_id and author_kind = 'person' and author_user_id = p_user_id and deleted_at is null;
  if not found then raise exception 'message_not_found'; end if;
  if v_message.body = p_body then return public.room_message_json(v_message); end if;
  if btrim(p_body) = '' and not exists (select 1 from public.room_files f where f.message_id = p_message_id) then
    raise exception 'message_empty';
  end if;

  update public.rooms set last_change_seq = last_change_seq + 1, updated_at = now()
  where id = p_room_id returning last_change_seq into v_change;
  update public.room_messages set body = p_body, edited_at = now(), change_seq = v_change
  where id = p_message_id returning * into v_message;

  v_json := public.room_message_json(v_message);
  perform public.broadcast_to_room(p_room_id, 'room.message', v_json);
  return v_json;
end;
$$;

revoke all on function edit_room_message(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function edit_room_message(uuid, uuid, uuid, text) to service_role;

-- Saves how far a person has read, for many rooms and threads at once.
-- p_reads: [{ "roomId", "seq" }] for a room, or [{ "roomId", "threadRootId", "seq" }] for a thread.
-- A position never moves back or past the end of the room, and a room the person may not read is skipped.
create or replace function mark_rooms_read(p_workspace_id uuid, p_user_id uuid, p_reads jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_read record;
  v_seq bigint;
begin
  for v_read in
    select r.id as room_id, r.last_seq, x."threadRootId" as root_id, x.seq
    from jsonb_to_recordset(p_reads) as x("roomId" uuid, "threadRootId" uuid, seq bigint)
    join public.rooms r on r.id = x."roomId" and r.workspace_id = p_workspace_id
    where exists (select 1 from public.room_reader_ids(r.id) u where u = p_user_id)
      and (x."threadRootId" is null or exists (
        select 1 from public.room_messages m where m.id = x."threadRootId" and m.room_id = r.id and m.thread_root_id is null))
    order by r.id
  loop
    v_seq := least(greatest(v_read.seq, 0), v_read.last_seq);
    insert into public.room_members as m (room_id, workspace_id, user_id, seen_through_seq, threads_seen)
    values (
      v_read.room_id, p_workspace_id, p_user_id,
      case when v_read.root_id is null then v_seq else 0 end,
      case when v_read.root_id is null then '{}'::jsonb else jsonb_build_object(v_read.root_id::text, v_seq) end
    )
    on conflict (room_id, user_id) do update set
      seen_through_seq = greatest(m.seen_through_seq, excluded.seen_through_seq),
      threads_seen = case when v_read.root_id is null then m.threads_seen
        else m.threads_seen || jsonb_build_object(v_read.root_id::text, greatest(coalesce((m.threads_seen->>v_read.root_id::text)::bigint, 0), v_seq)) end,
      updated_at = now();
  end loop;
  perform public.broadcast_signal('signals:user:' || p_user_id, 'room.read', jsonb_build_object('reads', p_reads));
end;
$$;

revoke all on function mark_rooms_read(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function mark_rooms_read(uuid, uuid, jsonb) to service_role;

-- One page of a room's top-level messages, oldest first, with a reply summary for this reader. The caller checks access.
-- newReplies: replies by others, after this person joined Draft, that they have not seen in the thread.
-- inThread: the person started the thread or replied in it.
create or replace function room_page(p_room_id uuid, p_user_id uuid, p_before_seq bigint default null, p_limit int default 40)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with me as (
    select u.created_at as joined_at, coalesce(m.threads_seen, '{}'::jsonb) as threads_seen
    from public.users u
    left join public.room_members m on m.user_id = u.id and m.room_id = p_room_id
    where u.id = p_user_id
  ),
  page as (
    select * from public.room_messages
    where room_id = p_room_id and thread_root_id is null and deleted_at is null
      and (p_before_seq is null or seq < p_before_seq)
    order by seq desc
    limit least(greatest(p_limit, 1), 100)
  )
  select coalesce(jsonb_agg(
    public.room_message_json(page::public.room_messages) || jsonb_build_object(
      'replyCount', replies.total, 'newReplies', replies.fresh, 'lastReplyAt', replies.last_at,
      'inThread', replies.mine or (page.author_kind = 'person' and page.author_user_id = p_user_id)
    ) order by page.seq
  ), '[]'::jsonb)
  from page
  cross join me
  cross join lateral (
    select count(*) as total, max(r.created_at) as last_at,
      count(*) filter (
        where r.seq > coalesce((me.threads_seen->>page.id::text)::bigint, 0)
          and r.created_at > me.joined_at
          and not (r.author_kind = 'person' and r.author_user_id is not distinct from p_user_id)
      ) as fresh,
      coalesce(bool_or(r.author_kind = 'person' and r.author_user_id = p_user_id), false) as mine
    from public.room_messages r
    where r.thread_root_id = page.id and r.deleted_at is null
  ) replies
$$;

revoke all on function room_page(uuid, uuid, bigint, int) from public, anon, authenticated;
grant execute on function room_page(uuid, uuid, bigint, int) to service_role;

-- Every room a person may read, with members, unread count and the newest messages, so opening the app takes one request.
-- p_room_id limits it to one room. unread counts top-level messages by others since the person joined Draft and last read.
-- hasThreadNews: a thread the person is in has replies they have not seen.
create or replace function list_rooms(p_workspace_id uuid, p_user_id uuid, p_messages int default 40, p_room_id uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'kind', r.kind,
    'name', r.name,
    'memberIds', case when r.kind = 'dm' then (
      select coalesce(jsonb_agg(x.user_id order by x.created_at, x.user_id), '[]'::jsonb) from public.room_members x where x.room_id = r.id
    ) else '[]'::jsonb end,
    'createdAt', r.created_at,
    'lastSeq', r.last_seq,
    'lastChangeSeq', r.last_change_seq,
    'lastMessageAt', (select max(m.created_at) from public.room_messages m where m.room_id = r.id and m.seq = r.last_seq),
    'seenThroughSeq', coalesce(me.seen_through_seq, 0),
    'unread', (
      select count(*) from public.room_messages m
      where m.room_id = r.id and m.thread_root_id is null and m.deleted_at is null
        and m.seq > coalesce(me.seen_through_seq, 0) and m.created_at > u.created_at
        and not (m.author_kind = 'person' and m.author_user_id is not distinct from p_user_id)
    ),
    'hasThreadNews', exists (
      select 1 from public.room_messages reply
      join public.room_messages root on root.id = reply.thread_root_id
      where reply.room_id = r.id and reply.deleted_at is null and reply.created_at > u.created_at
        and reply.seq > coalesce((me.threads_seen->>root.id::text)::bigint, 0)
        and not (reply.author_kind = 'person' and reply.author_user_id is not distinct from p_user_id)
        and (
          (root.author_kind = 'person' and root.author_user_id = p_user_id)
          or exists (select 1 from public.room_messages own where own.thread_root_id = root.id and own.author_kind = 'person' and own.author_user_id = p_user_id)
        )
    ),
    'messages', case when p_messages > 0 then public.room_page(r.id, p_user_id, null, p_messages) else '[]'::jsonb end
  ) order by r.created_at), '[]'::jsonb)
  from public.rooms r
  join public.users u on u.id = p_user_id
  left join public.room_members me on me.room_id = r.id and me.user_id = p_user_id
  where r.workspace_id = p_workspace_id
    and r.archived_at is null
    and (p_room_id is null or r.id = p_room_id)
    and exists (select 1 from public.room_reader_ids(r.id) reader where reader = p_user_id)
$$;

revoke all on function list_rooms(uuid, uuid, int, uuid) from public, anon, authenticated;
grant execute on function list_rooms(uuid, uuid, int, uuid) to service_role;


-- Room messages (broadcast) on "signals:user:<user id>": a person receives only their own topic. No insert policy, so only
-- the database sends.
create policy user_broadcast_select on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and public.realtime_topic_id('signals:user') = (select auth.uid())
  );
