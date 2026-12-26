-- Channels and group chats feed the company context. One-to-one DMs never do.

-- provider 'draft' is an internal connection that owns the source items made from rooms. No one connects it by hand.
alter table connections drop constraint if exists connections_provider_check;
alter table connections add constraint connections_provider_check
  check (provider in ('fireflies', 'slack', 'granola', 'linear', 'github', 'gmail', 'google_drive', 'google_calendar', 'claude_session', 'codex_session', 'manual_upload', 'mcp', 'draft'));

-- An edit moves change_seq but not seq, so the position has to follow change_seq. Nothing has used the column yet.
alter table public.rooms rename column sourced_through_seq to sourced_through_change_seq;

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
      where m.room_id = r.id and m.change_seq > r.sourced_through_change_seq and m.change_seq <= r.last_change_seq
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
    'changeSeq', m.change_seq,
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
