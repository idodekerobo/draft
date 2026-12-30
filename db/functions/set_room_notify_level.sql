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
