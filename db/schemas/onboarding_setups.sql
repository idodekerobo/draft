-- One resumable onboarding record shared by the CLI and the web app.
-- The continuation secret is stored only as a hash. Device pairing codes
-- stay in process memory.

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
