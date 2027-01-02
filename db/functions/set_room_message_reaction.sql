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
