-- Makes a channel, a DM or a group chat. p_member_ids is who the creator picked, and is ignored for a channel.
-- Asking for a DM that exists returns it. Returns { id, created }.
create or replace function create_room(
  p_workspace_id uuid,
  p_kind text,
  p_name text,
  p_created_by uuid,
  p_member_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := nullif(btrim(p_name), '');
  v_members uuid[];
  v_key text;
  v_id uuid;
begin
  if p_kind = 'dm' then
    select array_agg(distinct m order by m) into v_members from unnest(p_member_ids || p_created_by) as m;
    if cardinality(v_members) < 2 then raise exception 'members_required'; end if;
    if exists (
      select 1 from unnest(v_members) as m
      where not exists (
        select 1 from public.workspaces w
        join public.users u on u.primary_team_id = w.team_id and u.organization_id = w.organization_id and u.status <> 'disabled'
        where w.id = p_workspace_id and u.id = m
      )
    ) then
      raise exception 'member_not_found';
    end if;
    if cardinality(v_members) = 2 then
      v_key := v_members[1]::text || ':' || v_members[2]::text;
      v_name := null;
    elsif v_name is null then
      raise exception 'name_required';
    end if;
  elsif v_name is null then
    raise exception 'name_required';
  end if;

  begin
    insert into public.rooms (workspace_id, kind, name, dm_key, created_by_user_id)
    values (p_workspace_id, p_kind, v_name, v_key, p_created_by)
    returning id into v_id;
  exception when unique_violation then
    if v_key is null then raise exception 'name_taken'; end if;
    select id into v_id from public.rooms where workspace_id = p_workspace_id and dm_key = v_key;
    return jsonb_build_object('id', v_id, 'created', false);
  end;

  if p_kind = 'dm' then
    insert into public.room_members (room_id, workspace_id, user_id)
    select v_id, p_workspace_id, m from unnest(v_members) as m;
  end if;

  perform public.broadcast_to_room(v_id, 'room.created', jsonb_build_object('roomId', v_id));
  return jsonb_build_object('id', v_id, 'created', true);
end;
$$;

revoke all on function create_room(uuid, text, text, uuid, uuid[]) from public, anon, authenticated;
grant execute on function create_room(uuid, text, text, uuid, uuid[]) to service_role;
