-- Saves the rebuilt days of one room as source items and moves the room's position, in one transaction.
-- Returns false and saves nothing when another caller moved the position first.
-- A group chat's items are private with no owner: no person can search or open them. A one-to-one DM is refused.
-- p_items: [{ "day", "version", "occurredAt", "startedAt", "content", "contentHash", "title", "attendees" }].
create or replace function commit_room_sources(p_workspace_id uuid, p_room_id uuid, p_from_change_seq bigint, p_through_change_seq bigint, p_items jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_connection_id uuid;
  v_room public.rooms;
  v_item jsonb;
begin
  insert into public.connections (workspace_id, provider, connection_key, display_name, status)
  values (p_workspace_id, 'draft', 'rooms', 'Draft rooms', 'active')
  on conflict (workspace_id, provider, connection_key) do nothing;
  -- The connection is locked before the room, as in every other source write.
  select id into v_connection_id from public.connections
  where workspace_id = p_workspace_id and provider = 'draft' and connection_key = 'rooms' for update;

  select * into v_room from public.rooms where id = p_room_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'room_not_found'; end if;
  if v_room.kind = 'dm' and v_room.dm_key is not null then raise exception 'dm_not_sourced'; end if;
  if v_room.sourced_through_change_seq <> p_from_change_seq or p_through_change_seq > v_room.last_change_seq then return false; end if;

  for v_item in select * from jsonb_array_elements(p_items) loop
    perform public.upsert_source_item(
      p_workspace_id => p_workspace_id,
      p_connection_id => v_connection_id,
      p_item_type => 'message',
      p_external_id => 'room:' || p_room_id || ':' || (v_item->>'day'),
      p_external_version => v_item->>'version',
      p_occurred_at => (v_item->>'occurredAt')::timestamptz,
      p_content_markdown => v_item->>'content',
      p_content_hash => v_item->>'contentHash',
      p_metadata_json => jsonb_build_object(
        'title', v_item->>'title', 'attendees', coalesce(v_item->'attendees', '[]'::jsonb),
        'room_id', p_room_id, 'day', v_item->>'day', 'time_basis', 'source_event'),
      p_visibility => case when v_room.kind = 'channel' then 'shared' else 'private' end,
      p_representation_kind => 'source',
      p_source_time_start => (v_item->>'startedAt')::timestamptz,
      p_source_time_end => (v_item->>'occurredAt')::timestamptz
    );
  end loop;

  update public.rooms set sourced_through_change_seq = p_through_change_seq where id = p_room_id;
  return true;
end;
$$;

revoke all on function commit_room_sources(uuid, uuid, bigint, bigint, jsonb) from public, anon, authenticated;
grant execute on function commit_room_sources(uuid, uuid, bigint, bigint, jsonb) to service_role;
