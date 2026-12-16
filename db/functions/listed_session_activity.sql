-- The workspace signal payload for a session the sessions list shows: interactive, not Home, not deleted.
-- Any other session gets an empty payload, so a teammate cannot follow a private Home session's activity.
-- Call it after the sessions row is updated, so the values are current.
create or replace function listed_session_activity(p_session_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select jsonb_build_object('session_id', s.id, 'last_seq', s.last_seq,
      'last_turn_settled_seq', s.last_turn_settled_seq, 'last_event_at', s.last_event_at, 'status', s.status)
    from sessions s
    where s.id = p_session_id and s.session_type = 'interactive' and not s.is_home and s.deleted_at is null
  ), '{}'::jsonb);
$$;

revoke all on function listed_session_activity(uuid) from public, anon, authenticated;
grant execute on function listed_session_activity(uuid) to service_role;
