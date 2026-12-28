-- A person can mark a session unread. The flag is separate from seen_through_seq, which only moves forward.
alter table session_viewer_state add column marked_unread boolean not null default false;

-- Marks a session unread for one person, until they next see it (mark_session_seen clears the flag).
-- The seen-through cursor does not move. Only sessions the sessions list shows can be marked.
-- Raises session_not_found.
create or replace function mark_session_unread(p_user_id uuid, p_workspace_id uuid, p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform 1 from sessions
  where id = p_session_id and workspace_id = p_workspace_id
    and session_type = 'interactive' and not is_home and deleted_at is null;
  if not found then raise exception 'session_not_found'; end if;

  insert into session_viewer_state (user_id, session_id, workspace_id, marked_unread)
  values (p_user_id, p_session_id, p_workspace_id, true)
  on conflict (user_id, session_id) do update
    set marked_unread = true, updated_at = now();
end;
$$;

revoke all on function mark_session_unread(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function mark_session_unread(uuid, uuid, uuid) to service_role;

-- Records that a person has seen a session through a finished-turn seq. The cursor never moves back, and a seq
-- past the session's last finished turn is capped there. Seq 0 records a first open. Any call also clears the
-- person's marked_unread flag. Only sessions the sessions list shows can be marked. Returns the stored seen_through_seq, or raises session_not_found.
create or replace function mark_session_seen(p_user_id uuid, p_workspace_id uuid, p_session_id uuid, p_seq bigint)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_last bigint;
  v_seen bigint;
begin
  if p_seq is null or p_seq < 0 then raise exception 'invalid_seq'; end if;
  select last_turn_settled_seq into v_last from sessions
  where id = p_session_id and workspace_id = p_workspace_id
    and session_type = 'interactive' and not is_home and deleted_at is null;
  if not found then raise exception 'session_not_found'; end if;

  insert into session_viewer_state (user_id, session_id, workspace_id, seen_through_seq, first_opened_at)
  values (p_user_id, p_session_id, p_workspace_id, least(p_seq, v_last), now())
  on conflict (user_id, session_id) do update
    set seen_through_seq = greatest(session_viewer_state.seen_through_seq, excluded.seen_through_seq),
        first_opened_at = coalesce(session_viewer_state.first_opened_at, now()),
        marked_unread = false,
        updated_at = now()
  returning seen_through_seq into v_seen;
  return v_seen;
end;
$$;

revoke all on function mark_session_seen(uuid, uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function mark_session_seen(uuid, uuid, uuid, bigint) to service_role;
