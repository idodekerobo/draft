create table session_inputs (
  id              uuid primary key default gen_random_uuid(),
  session_id      uuid not null,
  workspace_id    uuid not null,
  author_user_id  uuid not null references users(id) on delete cascade,
  author_name     text not null,
  kind            text not null
                    check (kind in ('message', 'permission_decision', 'stop', 'end', 'set_mode')),
  payload         jsonb not null default '{}',
  state           text not null default 'queued'
                    check (state in ('queued', 'delivering', 'consumed', 'failed', 'uncertain', 'cancelled')),
  -- Why a queued input waits, or why a failed input failed.
  reason          text,
  consumed_seq    bigint,
  -- Set by a caller that retries safely. A repeat in the same session returns the first input.
  request_id      text,
  dismissed_at    timestamptz,
  -- Goes up on every update (see db/functions/bump_revision.sql). An app applies a pushed input only if its revision is newer.
  revision        bigint not null default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),

  foreign key (session_id, workspace_id)
    references sessions(id, workspace_id) on delete cascade
);

create index session_inputs_session_created_idx on session_inputs (session_id, created_at);

create unique index session_inputs_request_idx on session_inputs (session_id, request_id) where request_id is not null;

-- One winning decision per request. A failed decision does not count.
create unique index session_inputs_one_decision_idx
  on session_inputs (session_id, (payload->>'requestId'))
  where kind = 'permission_decision' and state <> 'failed';

alter table session_inputs enable row level security;

create policy session_inputs_select on session_inputs
  for select to authenticated
  using (
    exists (
      select 1 from workspaces w
      where w.id = session_inputs.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
    and exists (
      select 1 from sessions s
      where s.id = session_inputs.session_id
        and s.workspace_id = session_inputs.workspace_id
        and (not s.is_home or s.owner_user_id = auth.uid())
    )
  );

grant select on table session_inputs to authenticated;
grant select, update on table session_inputs to service_role;

create trigger session_inputs_bump_revision
  before update on session_inputs
  for each row execute function bump_revision();

-- Signal the session topic (see db/functions/signal_session_inputs.sql).
create trigger session_inputs_signal_insert
  after insert on session_inputs
  referencing new table as new_rows
  for each statement execute function signal_session_inputs();

create trigger session_inputs_signal_update
  after update on session_inputs
  referencing new table as new_rows
  for each statement execute function signal_session_inputs();

-- A message that names files in payload.attachment_ids links them to itself on insert
-- (see db/functions/link_session_input_attachments.sql).
create trigger session_inputs_link_attachments
  after insert on session_inputs
  for each row
  when (new.kind = 'message' and new.payload ? 'attachment_ids')
  execute function link_session_input_attachments();
