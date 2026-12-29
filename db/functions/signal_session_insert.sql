-- A new session appears in the sidebar. A session that continues another after a /clear also tells the one it
-- continues, so that session's view shows its new link.
create or replace function signal_session_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.broadcast_signal('signals:workspace:' || new.workspace_id, 'sessions');
  if new.previous_session_id is not null and exists(
    select 1 from public.sessions where id = new.previous_session_id and workspace_id = new.workspace_id
  ) then
    perform public.broadcast_signal('signals:session:' || new.previous_session_id, 'session');
  end if;
  return null;
end;
$$;

revoke all on function signal_session_insert() from public, anon, authenticated;
grant execute on function signal_session_insert() to service_role;
