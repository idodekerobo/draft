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
