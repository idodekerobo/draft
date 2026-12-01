-- Locks the user and the invite, then assigns membership once.
-- The same org and team is success. Any other membership is a conflict.
create or replace function public.accept_workspace_invite(
  p_user_id uuid,
  p_token text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invite public.invites%rowtype;
  v_org uuid;
  v_team uuid;
  v_workspace uuid;
  v_already boolean;
begin
  select * into v_invite
  from public.invites
  where token = p_token
  for update;

  if not found then
    raise exception 'invite_not_found';
  end if;
  if v_invite.status <> 'active' then
    raise exception 'invite_inactive';
  end if;
  if v_invite.expires_at <= now() then
    update public.invites set status = 'expired' where id = v_invite.id;
    raise exception 'invite_expired';
  end if;

  select organization_id, primary_team_id
  into v_org, v_team
  from public.users
  where id = p_user_id
  for update;

  if not found then
    raise exception 'user_not_found';
  end if;

  v_already := v_org is not null;
  if v_already and (v_org <> v_invite.organization_id or v_team is distinct from v_invite.team_id) then
    raise exception 'membership_conflict';
  end if;

  if not v_already then
    update public.users
    set organization_id = v_invite.organization_id,
        primary_team_id = v_invite.team_id,
        status = 'active'
    where id = p_user_id;
  end if;

  select id into v_workspace
  from public.workspaces
  where organization_id = v_invite.organization_id
    and team_id = v_invite.team_id
  order by created_at asc
  limit 1;

  return jsonb_build_object(
    'organization_id', v_invite.organization_id,
    'team_id', v_invite.team_id,
    'workspace_id', v_workspace,
    'already_member', v_already
  );
end;
$$;

revoke all on function public.accept_workspace_invite(uuid, text) from public, anon, authenticated;
grant execute on function public.accept_workspace_invite(uuid, text) to service_role;
