-- One resumable onboarding record shared by the CLI and the web app.
-- The continuation secret is stored only as a hash. Device pairing codes
-- stay in process memory. Membership, connections and model readiness are
-- read from their own tables when a client asks.

create table public.onboarding_setups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users(id) on delete cascade,
  capability_hash text,
  capability_expires_at timestamptz,
  outcomes text[],
  team_intent text check (team_intent is null or team_intent in ('create', 'join')),
  team_name text,
  invite_token text,
  workspace_id uuid references public.workspaces(id),
  pairing_attempt_id uuid,
  pairing_expires_at timestamptz,
  version integer not null default 1,
  cancelled_at timestamptz,
  finished_at timestamptz,
  decisions jsonb not null default '{}'::jsonb,
  operation_refs jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint onboarding_setups_outcomes_known check (
    outcomes is null
    or outcomes <@ array['meeting-follow-ups', 'teammate-handoff', 'gtm-routine']::text[]
  )
);

create unique index onboarding_setups_one_active_per_user
  on public.onboarding_setups (user_id)
  where user_id is not null and cancelled_at is null and finished_at is null;

create index onboarding_setups_recent_anonymous_idx
  on public.onboarding_setups (created_at)
  where user_id is null;

create trigger onboarding_setups_set_updated_at
  before update on public.onboarding_setups
  for each row execute function public.set_updated_at();

alter table public.onboarding_setups enable row level security;
revoke all on public.onboarding_setups from anon, authenticated;
grant select, insert, update on public.onboarding_setups to service_role;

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

-- Short lease so two onboarding imports cannot ingest the same connection at once.
create or replace function public.claim_connection_meeting_import(
  p_connection_id uuid,
  p_operation_id text,
  p_lease_until timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cursor jsonb;
  v_meetings jsonb;
  v_lease text;
  v_owner text;
begin
  select cursor_json into v_cursor
  from public.connections
  where id = p_connection_id
  for update;

  if not found then
    raise exception 'connection_not_found';
  end if;

  v_meetings := coalesce(v_cursor -> 'recent_meetings', '{}'::jsonb);
  v_lease := v_meetings ->> 'lease_until';
  v_owner := v_meetings ->> 'operation_id';

  if v_lease is not null
     and v_lease::timestamptz > now()
     and v_owner is distinct from p_operation_id
  then
    return jsonb_build_object('claimed', false, 'recent_meetings', v_meetings);
  end if;

  v_meetings := v_meetings || jsonb_build_object(
    'operation_id', p_operation_id,
    'lease_until', p_lease_until,
    'status', 'running'
  );
  v_cursor := jsonb_set(coalesce(v_cursor, '{}'::jsonb), '{recent_meetings}', v_meetings, true);

  update public.connections
  set cursor_json = v_cursor
  where id = p_connection_id;

  return jsonb_build_object('claimed', true, 'recent_meetings', v_meetings);
end;
$$;

revoke all on function public.claim_connection_meeting_import(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_connection_meeting_import(uuid, text, timestamptz) to service_role;
