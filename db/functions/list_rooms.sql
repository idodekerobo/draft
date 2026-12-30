-- Every room a person may read, with members, unread count and the newest messages, so opening the app takes one request.
-- p_room_id limits it to one room. unread counts top-level messages by others since the person joined Draft and last read.
-- hasThreadNews: a thread the person is in has replies they have not seen.
-- hasMention: a message or reply they have not seen mentions them.
create or replace function list_rooms(p_workspace_id uuid, p_user_id uuid, p_messages int default 40, p_room_id uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'kind', r.kind,
    'name', r.name,
    'memberIds', case when r.kind = 'dm' then (
      select coalesce(jsonb_agg(x.user_id order by x.created_at, x.user_id), '[]'::jsonb) from public.room_members x where x.room_id = r.id
    ) else '[]'::jsonb end,
    'createdAt', r.created_at,
    'lastSeq', r.last_seq,
    'lastChangeSeq', r.last_change_seq,
    'lastMessageAt', (select max(m.created_at) from public.room_messages m where m.room_id = r.id and m.seq = r.last_seq),
    'seenThroughSeq', coalesce(me.seen_through_seq, 0),
    'unread', (
      select count(*) from public.room_messages m
      where m.room_id = r.id and m.thread_root_id is null and m.deleted_at is null
        and m.seq > coalesce(me.seen_through_seq, 0) and m.created_at > u.created_at
        and not (m.author_kind = 'person' and m.author_user_id is not distinct from p_user_id)
    ),
    'hasThreadNews', exists (
      select 1 from public.room_messages reply
      join public.room_messages root on root.id = reply.thread_root_id
      where reply.room_id = r.id and reply.deleted_at is null and reply.created_at > u.created_at
        and reply.seq > coalesce((me.threads_seen->>root.id::text)::bigint, 0)
        and not (reply.author_kind = 'person' and reply.author_user_id is not distinct from p_user_id)
        and (
          (root.author_kind = 'person' and root.author_user_id = p_user_id)
          or exists (select 1 from public.room_messages own where own.thread_root_id = root.id and own.author_kind = 'person' and own.author_user_id = p_user_id)
        )
    ),
    'notifyLevel', me.notify_level,
    'hasMention', exists (
      select 1 from public.room_messages m
      where m.room_id = r.id and m.deleted_at is null and m.created_at > u.created_at
        and m.mentioned_user_ids @> array[p_user_id]
        and m.seq > case when m.thread_root_id is null then coalesce(me.seen_through_seq, 0)
          else coalesce((me.threads_seen->>m.thread_root_id::text)::bigint, 0) end
        and not (m.author_kind = 'person' and m.author_user_id is not distinct from p_user_id)
    ),
    'messages', case when p_messages > 0 then public.room_page(r.id, p_user_id, null, p_messages) else '[]'::jsonb end
  ) order by r.created_at), '[]'::jsonb)
  from public.rooms r
  join public.users u on u.id = p_user_id
  left join public.room_members me on me.room_id = r.id and me.user_id = p_user_id
  where r.workspace_id = p_workspace_id
    and r.archived_at is null
    and (p_room_id is null or r.id = p_room_id)
    and exists (select 1 from public.room_reader_ids(r.id) reader where reader = p_user_id)
$$;

revoke all on function list_rooms(uuid, uuid, int, uuid) from public, anon, authenticated;
grant execute on function list_rooms(uuid, uuid, int, uuid) to service_role;
