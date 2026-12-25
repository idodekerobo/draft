-- Who may read a room. The API, file links and live updates all use this and nothing else.
-- A channel: everyone in the workspace. A DM or group chat: its members who are still in the workspace.
create or replace function room_reader_ids(p_room_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select u.id
  from public.rooms r
  join public.workspaces w on w.id = r.workspace_id and w.access_mode = 'team_default'
  join public.users u on u.primary_team_id = w.team_id and u.organization_id = w.organization_id and u.status <> 'disabled'
  where r.id = p_room_id
    and (
      r.kind = 'channel'
      or exists (select 1 from public.room_members m where m.room_id = r.id and m.user_id = u.id)
    )
$$;

revoke all on function room_reader_ids(uuid) from public, anon, authenticated;
grant execute on function room_reader_ids(uuid) to service_role;
