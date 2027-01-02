-- Emoji reactions on room messages. content_change_seq keeps reactions from rebuilding company context.
alter table public.room_messages
  add column reactions jsonb not null default '[]'::jsonb,
  add column content_change_seq bigint not null default 0;

update public.room_messages set content_change_seq = change_seq;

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
    'reactions', p_message.reactions,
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

  insert into public.room_messages (id, room_id, workspace_id, seq, change_seq, content_change_seq, author_kind, author_user_id, agent_run_id, thread_root_id, body, metadata, mentioned_user_ids)
  values (p_id, p_room_id, p_workspace_id, v_room.last_seq, v_room.last_change_seq, v_room.last_change_seq, p_author_kind, p_author_user_id, p_agent_run_id, p_thread_root_id, p_body, coalesce(p_metadata, '{}'::jsonb),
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
  update public.room_messages set body = p_body, mentioned_user_ids = v_mentioned, edited_at = now(), change_seq = v_change, content_change_seq = v_change
  where id = p_message_id returning * into v_message;

  v_json := public.room_message_json(v_message);
  perform public.broadcast_to_room(p_room_id, 'room.message', v_json);
  return v_json;
end;
$$;

revoke all on function edit_room_message(uuid, uuid, uuid, text, uuid[]) from public, anon, authenticated;
grant execute on function edit_room_message(uuid, uuid, uuid, text, uuid[]) to service_role;

-- The rooms whose changes the company context has not read yet, with the days to rebuild.
-- Channels and group chats only: a one-to-one DM (dm_key is set) is never returned.
-- A thread belongs to the day of its first message, so it stays in one piece. Days are UTC.
-- Only a person's new or edited message makes a day due. An agent's post alone does not, so a routine that posts
-- in a room does not start a context update about itself.
create or replace function pending_room_source_days(p_workspace_id uuid)
returns table (room_id uuid, room_kind text, room_name text, from_change_seq bigint, through_change_seq bigint, days date[])
language sql
stable
security definer
set search_path = ''
as $$
  select r.id, r.kind, r.name, r.sourced_through_change_seq, r.last_change_seq,
    coalesce((
      select array_agg(distinct (root.created_at at time zone 'UTC')::date order by (root.created_at at time zone 'UTC')::date)
      from public.room_messages m
      join public.room_messages root on root.id = coalesce(m.thread_root_id, m.id)
      where m.room_id = r.id and m.content_change_seq > r.sourced_through_change_seq and m.content_change_seq <= r.last_change_seq
        and m.author_kind = 'person' and m.deleted_at is null and root.deleted_at is null
    ), '{}'::date[])
  from public.rooms r
  where r.workspace_id = p_workspace_id
    and (r.kind = 'channel' or r.dm_key is null)
    and r.last_change_seq > r.sourced_through_change_seq
  order by r.created_at, r.id
$$;

revoke all on function pending_room_source_days(uuid) from public, anon, authenticated;
grant execute on function pending_room_source_days(uuid) to service_role;

-- The messages of one UTC day in a room, each thread right after its first message. Replies come with their thread,
-- whatever day they were sent.
create or replace function read_room_day(p_room_id uuid, p_day date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id,
    'changeSeq', m.content_change_seq,
    'threadRootId', m.thread_root_id,
    'authorKind', m.author_kind,
    'authorName', coalesce(u.display_name, u.email),
    'body', m.body,
    'createdAt', m.created_at,
    'files', coalesce((select jsonb_agg(f.name order by f.position) from public.room_files f where f.message_id = m.id), '[]'::jsonb)
  ) order by root.seq, m.seq), '[]'::jsonb)
  from public.room_messages root
  join public.room_messages m on m.id = root.id or m.thread_root_id = root.id
  left join public.users u on u.id = m.author_user_id
  where root.room_id = p_room_id and root.thread_root_id is null and root.deleted_at is null and m.deleted_at is null
    and root.created_at >= (p_day::timestamp at time zone 'UTC')
    and root.created_at < ((p_day + 1)::timestamp at time zone 'UTC')
$$;

revoke all on function read_room_day(uuid, date) from public, anon, authenticated;
grant execute on function read_room_day(uuid, date) to service_role;

-- Adds or removes one actor's emoji on a message. The actor is a person, or the agent that acts for them; each removes only
-- its own. change_seq moves, so every app picks it up. It is not an edit, and content_change_seq stays.
create or replace function set_room_message_reaction(p_message_id uuid, p_room_id uuid, p_user_id uuid, p_emoji text, p_on boolean, p_actor_kind text default 'person')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms;
  v_message public.room_messages;
  v_key text := case p_actor_kind when 'agent' then 'agentUserIds' else 'userIds' end;
  v_entry jsonb;
  v_reactions jsonb;
  v_change bigint;
  v_json jsonb;
begin
  -- The room is locked first, as in post_room_message, so two reactions cannot overwrite each other.
  select * into v_room from public.rooms where id = p_room_id for update;
  if not found or not exists (select 1 from public.room_reader_ids(p_room_id) r where r = p_user_id) then
    raise exception 'message_not_found';
  end if;
  select * into v_message from public.room_messages where id = p_message_id and room_id = p_room_id and deleted_at is null;
  if not found then raise exception 'message_not_found'; end if;
  if v_room.archived_at is not null then raise exception 'room_archived'; end if;

  select e into v_entry from jsonb_array_elements(v_message.reactions) e where e->>'emoji' = p_emoji;
  -- Asking for what is already so changes nothing, so a retried request is safe.
  if p_on = coalesce((v_entry->v_key) ? p_user_id::text, false) then return public.room_message_json(v_message); end if;

  v_reactions := v_message.reactions;
  if v_entry is null then
    -- Only stops a runaway script or agent.
    if jsonb_array_length(v_reactions) >= 100 then raise exception 'reaction_limit'; end if;
    v_entry := jsonb_build_object('emoji', p_emoji, 'userIds', '[]'::jsonb, 'agentUserIds', '[]'::jsonb);
    v_reactions := v_reactions || jsonb_build_array(v_entry);
  end if;
  v_entry := jsonb_set(v_entry, array[v_key],
    case when p_on then (v_entry->v_key) || to_jsonb(p_user_id::text) else (v_entry->v_key) - p_user_id::text end);
  select coalesce(jsonb_agg(case when t.e->>'emoji' = p_emoji then v_entry else t.e end order by t.position), '[]'::jsonb)
  into v_reactions
  from jsonb_array_elements(v_reactions) with ordinality as t(e, position)
  where t.e->>'emoji' <> p_emoji or jsonb_array_length(v_entry->'userIds') + jsonb_array_length(v_entry->'agentUserIds') > 0;

  update public.rooms set last_change_seq = last_change_seq + 1, updated_at = now()
  where id = p_room_id returning last_change_seq into v_change;
  update public.room_messages set reactions = v_reactions, change_seq = v_change
  where id = p_message_id returning * into v_message;

  v_json := public.room_message_json(v_message);
  perform public.broadcast_to_room(p_room_id, 'room.message', v_json);
  return v_json;
end;
$$;

revoke all on function set_room_message_reaction(uuid, uuid, uuid, text, boolean, text) from public, anon, authenticated;
grant execute on function set_room_message_reaction(uuid, uuid, uuid, text, boolean, text) to service_role;
