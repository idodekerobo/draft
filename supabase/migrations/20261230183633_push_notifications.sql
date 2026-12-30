-- Push notifications and mentions for rooms.
alter table public.room_messages add column mentioned_user_ids uuid[] not null default '{}';
alter table public.room_members add column notify_level text check (notify_level in ('all', 'mentions', 'mute'));
alter table public.users add column push_settings jsonb not null default '{}'::jsonb;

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

-- A new argument would add a second function beside the old one, so the old ones go first. The new argument has a
-- default, so a backend that does not send it keeps working.
drop function public.post_room_message(uuid, uuid, uuid, text, uuid, uuid, uuid, text, jsonb, uuid[]);
drop function public.edit_room_message(uuid, uuid, uuid, text);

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
    'mentionedUserIds', to_jsonb(p_message.mentioned_user_ids),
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
  p_file_ids uuid[] default '{}',
  p_mentioned_user_ids uuid[] default '{}'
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
  -- The replies route shows the first 500, so one more would never be seen. The room lock makes the count exact.
  if p_thread_root_id is not null and (
    select count(*) from public.room_messages m where m.thread_root_id = p_thread_root_id and m.deleted_at is null
  ) >= 500 then
    raise exception 'thread_full';
  end if;

  update public.rooms set last_seq = last_seq + 1, last_change_seq = last_change_seq + 1, updated_at = now()
  where id = p_room_id returning * into v_room;

  insert into public.room_messages (id, room_id, workspace_id, seq, change_seq, author_kind, author_user_id, agent_run_id, thread_root_id, body, metadata, mentioned_user_ids)
  values (p_id, p_room_id, p_workspace_id, v_room.last_seq, v_room.last_change_seq, p_author_kind, p_author_user_id, p_agent_run_id, p_thread_root_id, p_body, coalesce(p_metadata, '{}'::jsonb),
    -- A mention of someone who cannot read the room is dropped.
    array(select r from public.room_reader_ids(p_room_id) r where r = any(p_mentioned_user_ids)))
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

revoke all on function post_room_message(uuid, uuid, uuid, text, uuid, uuid, uuid, text, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function post_room_message(uuid, uuid, uuid, text, uuid, uuid, uuid, text, jsonb, uuid[], uuid[]) to service_role;

-- Changes the text of a person's own message. Its place and the unread count stay the same; change_seq moves, so every app
-- picks the edit up. The old text is not kept.
create or replace function edit_room_message(p_message_id uuid, p_room_id uuid, p_user_id uuid, p_body text, p_mentioned_user_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message public.room_messages;
  v_change bigint;
  v_mentioned uuid[];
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
  -- Null keeps the mentions, for an app that does not send them.
  v_mentioned := case when p_mentioned_user_ids is null then v_message.mentioned_user_ids
    else array(select r from public.room_reader_ids(p_room_id) r where r = any(p_mentioned_user_ids)) end;
  if v_message.body = p_body and v_mentioned = v_message.mentioned_user_ids then return public.room_message_json(v_message); end if;
  if btrim(p_body) = '' and not exists (select 1 from public.room_files f where f.message_id = p_message_id) then
    raise exception 'message_empty';
  end if;

  update public.rooms set last_change_seq = last_change_seq + 1, updated_at = now()
  where id = p_room_id returning last_change_seq into v_change;
  update public.room_messages set body = p_body, mentioned_user_ids = v_mentioned, edited_at = now(), change_seq = v_change
  where id = p_message_id returning * into v_message;

  v_json := public.room_message_json(v_message);
  perform public.broadcast_to_room(p_room_id, 'room.message', v_json);
  return v_json;
end;
$$;

revoke all on function edit_room_message(uuid, uuid, uuid, text, uuid[]) from public, anon, authenticated;
grant execute on function edit_room_message(uuid, uuid, uuid, text, uuid[]) to service_role;

-- Every room a person may read, with members, unread count and the newest messages, so opening the app takes one request.
-- p_room_id limits it to one room. unread counts top-level messages by others since the person joined Draft and last read.
-- hasThreadNews: a thread the person is in has replies they have not seen.
-- hasMention: a message or reply they have not seen mentions them.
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
    'notifyLevel', me.notify_level,
    'hasMention', exists (
      select 1 from public.room_messages m
      where m.room_id = r.id and m.deleted_at is null and m.created_at > u.created_at
        and m.mentioned_user_ids @> array[p_user_id]
        and m.seq > case when m.thread_root_id is null then coalesce(me.seen_through_seq, 0)
          else coalesce((me.threads_seen->>m.thread_root_id::text)::bigint, 0) end
        and not (m.author_kind = 'person' and m.author_user_id is not distinct from p_user_id)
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

-- Saves a person's push choice for one room. Null goes back to their own settings. In a DM or group chat a room_members
-- row gives access, so this only changes a row that is there and never adds one.
create or replace function set_room_notify_level(p_workspace_id uuid, p_room_id uuid, p_user_id uuid, p_level text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
begin
  select kind into v_kind from public.rooms where id = p_room_id and workspace_id = p_workspace_id;
  if v_kind is null or not exists (select 1 from public.room_reader_ids(p_room_id) r where r = p_user_id) then
    raise exception 'room_not_found';
  end if;
  if v_kind = 'channel' then
    insert into public.room_members (room_id, workspace_id, user_id, notify_level)
    values (p_room_id, p_workspace_id, p_user_id, p_level)
    on conflict (room_id, user_id) do update set notify_level = excluded.notify_level, updated_at = now();
  else
    update public.room_members set notify_level = p_level, updated_at = now() where room_id = p_room_id and user_id = p_user_id;
  end if;
end;
$$;

revoke all on function set_room_notify_level(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function set_room_notify_level(uuid, uuid, uuid, text) to service_role;
