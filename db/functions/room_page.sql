-- One page of a room's top-level messages, oldest first, with a reply summary for this reader. The caller checks access.
-- newReplies: replies by others, after this person joined Draft, that they have not seen in the thread.
-- inThread: the person started the thread or replied in it.
create or replace function room_page(p_room_id uuid, p_user_id uuid, p_before_seq bigint default null, p_limit int default 40)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with me as (
    select u.created_at as joined_at, coalesce(m.threads_seen, '{}'::jsonb) as threads_seen
    from public.users u
    left join public.room_members m on m.user_id = u.id and m.room_id = p_room_id
    where u.id = p_user_id
  ),
  page as (
    select * from public.room_messages
    where room_id = p_room_id and thread_root_id is null and deleted_at is null
      and (p_before_seq is null or seq < p_before_seq)
    order by seq desc
    limit least(greatest(p_limit, 1), 100)
  )
  select coalesce(jsonb_agg(
    public.room_message_json(page::public.room_messages) || jsonb_build_object(
      'replyCount', replies.total, 'newReplies', replies.fresh, 'lastReplyAt', replies.last_at,
      'inThread', replies.mine or (page.author_kind = 'person' and page.author_user_id = p_user_id)
    ) order by page.seq
  ), '[]'::jsonb)
  from page
  cross join me
  cross join lateral (
    select count(*) as total, max(r.created_at) as last_at,
      count(*) filter (
        where r.seq > coalesce((me.threads_seen->>page.id::text)::bigint, 0)
          and r.created_at > me.joined_at
          and not (r.author_kind = 'person' and r.author_user_id is not distinct from p_user_id)
      ) as fresh,
      coalesce(bool_or(r.author_kind = 'person' and r.author_user_id = p_user_id), false) as mine
    from public.room_messages r
    where r.thread_root_id = page.id and r.deleted_at is null
  ) replies
$$;

revoke all on function room_page(uuid, uuid, bigint, int) from public, anon, authenticated;
grant execute on function room_page(uuid, uuid, bigint, int) to service_role;
