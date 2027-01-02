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
