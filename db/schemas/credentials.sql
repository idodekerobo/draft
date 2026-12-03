-- TODO: no RLS policies are defined for `authenticated` on this table by design.
-- RLS is enabled with zero policies, so ordinary user/desktop roles get zero
-- rows; only the trusted service role (which bypasses RLS in Supabase) may
-- read secret payloads. Do not add an `authenticated` select policy here.
-- TODO: `provider` has no CHECK constraint. Allowed values live only in the
-- CredentialProvider TS union (backend/src/types/enums.ts) -- update that
-- type, not this file, when adding a value.
-- `session_project_id`/`allowed_providers` scope an `agent_session_ingest`
-- credential to one project + provider set. Both are nullable: a null
-- `session_project_id` marks a legacy `claude_session_ingest` credential,
-- which the ingest route detects and falls back to workspace-scoped
-- behavior for -- no backfill, ever.
-- `lease_run_id`/`lease_expires_at` hold a credential for one run at a time (see
-- acquire_credential_lease). Both are null when no run holds it. `checkpoint_revision` is the newest refreshed login the
-- lease holder wrote back (see save_refreshed_credential); it restarts at 0 for each new holder.
create table credentials (
  id                       uuid primary key default gen_random_uuid(),
  workspace_id             uuid not null references workspaces(id) on delete cascade,
  provider                 text not null,
  label                    text,
  encrypted_payload        bytea not null,
  encryption_key_version   text not null,
  status                   text not null default 'active'
                              check (status in ('active', 'revoked', 'expired')),
  expires_at               timestamptz,
  last_used_at             timestamptz,
  session_project_id       uuid,
  allowed_providers        text[],
  lease_run_id             uuid,
  lease_expires_at         timestamptz,
  checkpoint_revision      integer not null default 0,
  created_by_user_id       uuid references users(id) on delete set null,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),

  unique (id, workspace_id),
  foreign key (session_project_id, workspace_id)
    references session_projects(id, workspace_id)
);

-- One login per workspace for each harness provider, across all statuses (see save_harness_credential).
create unique index credentials_one_harness_login_idx
  on credentials (workspace_id, provider)
  where provider in ('claude_code', 'codex_chatgpt_auth');

alter table credentials enable row level security;

grant select on table credentials to service_role;
