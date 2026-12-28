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
