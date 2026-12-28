-- What each person has with each session: how far they have seen it, and whether they pinned it or marked it unread.
-- seen_through_seq is the seq of the latest finished turn (turn_settled) they have seen. A session is unread for a
-- person when sessions.last_turn_settled_seq is past it. It is null until they open the session: a pin alone makes
-- a row, and a teammate's session with a null seen_through_seq is never unread. Their own sessions count without a row.
-- marked_unread is their own reminder: the session is unread whatever the cursor says, until they see it again.
-- pinned_at is when they pinned it; null means not pinned. Pins are personal, and the earliest pin sorts first.
-- Written only through mark_session_seen, mark_session_unread and set_session_pinned (db/functions).
create table session_viewer_state (
  user_id           uuid not null references users(id) on delete cascade,
  session_id        uuid not null,
  workspace_id      uuid not null,
  seen_through_seq  bigint check (seen_through_seq >= 0),
  first_opened_at   timestamptz,
  pinned_at         timestamptz,
  updated_at        timestamptz not null default now(),
  marked_unread     boolean not null default false,

  primary key (user_id, session_id),
  foreign key (session_id, workspace_id)
    references sessions(id, workspace_id) on delete cascade
);

create index session_viewer_state_session_idx on session_viewer_state (session_id);

alter table session_viewer_state enable row level security;

create policy session_viewer_state_select on session_viewer_state
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from workspaces w
      where w.id = session_viewer_state.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
  );

grant select on table session_viewer_state to authenticated;
grant select, insert, update on table session_viewer_state to service_role;
