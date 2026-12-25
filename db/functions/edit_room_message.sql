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
