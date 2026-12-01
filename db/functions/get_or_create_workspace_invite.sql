-- One active invite per team. The team row lock stops two callers creating two links.
create or replace function public.get_or_create_workspace_invite(
  p_organization_id uuid,
  p_team_id uuid,
  p_token text,
  p_expires_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token text;
  v_expires timestamptz;
begin
  perform 1
  from public.teams
  where id = p_team_id
    and organization_id = p_organization_id
  for update;

  if not found then
    raise exception 'team_not_found';
  end if;

  select token, expires_at
  into v_token, v_expires
  from public.invites
  where organization_id = p_organization_id
    and team_id = p_team_id
    and status = 'active'
    and expires_at > now()
  order by created_at desc
  limit 1;

  if v_token is not null then
    return jsonb_build_object('token', v_token, 'expires_at', v_expires, 'created', false);
  end if;

  insert into public.invites (organization_id, team_id, token, expires_at)
  values (p_organization_id, p_team_id, p_token, p_expires_at)
  returning token, expires_at into v_token, v_expires;

  return jsonb_build_object('token', v_token, 'expires_at', v_expires, 'created', true);
end;
$$;

revoke all on function public.get_or_create_workspace_invite(uuid, uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.get_or_create_workspace_invite(uuid, uuid, text, timestamptz) to service_role;
