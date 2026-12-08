-- How far each person has seen each session: the seq of the latest finished turn (turn_settled) they have seen.
-- A session is unread for a person when sessions.last_turn_settled_seq is past their seen_through_seq.
-- A row exists for a session the person opened at least once; their own sessions count without a row.
-- Written only through mark_session_seen (db/functions/mark_session_seen.sql).
create table session_seen (
  user_id           uuid not null references users(id) on delete cascade,
  session_id        uuid not null,
  workspace_id      uuid not null,
  seen_through_seq  bigint not null default 0 check (seen_through_seq >= 0),
  first_opened_at   timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  primary key (user_id, session_id),
  foreign key (session_id, workspace_id)
    references sessions(id, workspace_id) on delete cascade
);

create index session_seen_session_idx on session_seen (session_id);

alter table session_seen enable row level security;

create policy session_seen_select on session_seen
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from workspaces w
      where w.id = session_seen.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
  );

grant select on table session_seen to authenticated;
grant select, insert, update on table session_seen to service_role;
