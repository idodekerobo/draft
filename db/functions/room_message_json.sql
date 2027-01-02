-- A message as the apps receive it, from the API and from live updates. File storage paths stay out.
create or replace function room_message_json(p_message public.room_messages)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_message.id,
    'roomId', p_message.room_id,
    'seq', p_message.seq,
    'changeSeq', p_message.change_seq,
    'authorKind', p_message.author_kind,
    'authorUserId', p_message.author_user_id,
    'agentRunId', p_message.agent_run_id,
    'threadRootId', p_message.thread_root_id,
    'body', p_message.body,
    'mentionedUserIds', to_jsonb(p_message.mentioned_user_ids),
    'metadata', p_message.metadata,
    'reactions', p_message.reactions,
    'createdAt', p_message.created_at,
    'editedAt', p_message.edited_at,
    'files', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'name', f.name, 'mime', f.mime, 'sizeBytes', f.size_bytes,
        'metadata', (f.metadata - 'coverPath') || case when f.metadata ? 'coverPath' then '{"hasCover": true}'::jsonb else '{}'::jsonb end
      ) order by f.position)
      from public.room_files f where f.message_id = p_message.id
    ), '[]'::jsonb)
  )
$$;

revoke all on function room_message_json(public.room_messages) from public, anon, authenticated;
grant execute on function room_message_json(public.room_messages) to service_role;
