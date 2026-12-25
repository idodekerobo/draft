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
