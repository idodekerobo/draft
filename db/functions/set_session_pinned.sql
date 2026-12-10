-- Pins or unpins a session for one person. Pinning again keeps the first pin time, so pin order stays put.
-- Only sessions the sessions list shows can be pinned. Returns the pin time, or null after an unpin.
-- Raises session_not_found.
create or replace function set_session_pinned(p_user_id uuid, p_workspace_id uuid, p_session_id uuid, p_pinned boolean)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pinned_at timestamptz;
begin
  perform 1 from sessions
  where id = p_session_id and workspace_id = p_workspace_id
    and session_type = 'interactive' and not is_home and deleted_at is null;
  if not found then raise exception 'session_not_found'; end if;

  if p_pinned then
    insert into session_viewer_state (user_id, session_id, workspace_id, pinned_at)
    values (p_user_id, p_session_id, p_workspace_id, now())
    on conflict (user_id, session_id) do update
      set pinned_at = coalesce(session_viewer_state.pinned_at, now()), updated_at = now()
    returning pinned_at into v_pinned_at;
  else
    update session_viewer_state set pinned_at = null, updated_at = now()
    where user_id = p_user_id and session_id = p_session_id and pinned_at is not null;
  end if;
  return v_pinned_at;
end;
$$;

revoke all on function set_session_pinned(uuid, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function set_session_pinned(uuid, uuid, uuid, boolean) to service_role;
