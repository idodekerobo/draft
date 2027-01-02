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
