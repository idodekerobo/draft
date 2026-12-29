-- One thing Draft tells a person, independent of channel. Each send on a channel is a notification_deliveries row.
-- Bodies are stored on the row. A private row is read by its recipient and its sender; a shared row by any member.
create table notifications (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  recipient_person_id uuid not null,
  -- The human whose authority the send used (routine owner or caller). Null for system rows.
  sender_user_id      uuid references users(id) on delete set null,
  type                text not null
                        check (type in ('message', 'todo_routed', 'run_failed', 'connection_attention', 'identity_proposed', 'todo_reassign', 'question')),
  subject             text not null check (char_length(subject) between 1 and 200),
  body_text           text not null,
  body_html           text,
  link                text,
  -- private: only the recipient and the sender read it. shared: any member of the workspace.
  visibility          text not null default 'private' check (visibility in ('private', 'shared')),
  agent_run_id        uuid,
  scheduled_task_id   uuid,
  -- The same key with the same content_hash returns this row. The same key with another hash is refused.
  idempotency_key     text not null,
  content_hash        text not null,
  -- What the recipient must do: ack (acknowledge or finish it), answer (a question) or choose (pick one of several).
  -- Null: nothing waits on them. A notification that needs something stays open until done, not_mine or retracted
  -- (a question that stopped mattering, or an undone Not mine's reassign card).
  needs               text check (needs in ('ack', 'answer', 'choose')),
  state               text not null default 'open' check (state in ('open', 'done', 'not_mine', 'retracted')),
  -- What the notification is about, such as a notification or an approval.
  ref_type            text,
  ref_id              text,
  -- key is stable across runs, so a later run finds an open question instead of asking again.
  key                 text check (key is null or key ~ '^[a-z0-9_.-]{3,120}$'),
  -- What only some types carry. todo_routed: matchedIdentityId, the identity match that routed it. question: answer (1 to
  -- 2000 characters), answeredBy ('person', or 'evidence' when a run settled it) and evidence (the sources it cited). reason: why a question was passed on or retracted.
  payload             jsonb not null default '{}',
  seen_at             timestamptz,
  acted_at            timestamptz,
  created_at          timestamptz not null default now(),

  constraint notifications_key_type check (key is null or type = 'question'),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (recipient_person_id, workspace_id)
    references people(id, workspace_id) on delete cascade,
  foreign key (agent_run_id, workspace_id)
    references agent_runs(id, workspace_id) on delete set null (agent_run_id),
  foreign key (scheduled_task_id, workspace_id)
    references scheduled_tasks(id, workspace_id) on delete set null (scheduled_task_id)
);

create index notifications_workspace_created_idx on notifications (workspace_id, created_at desc);
create index notifications_recipient_created_idx on notifications (recipient_person_id, created_at desc);
create index notifications_needs_idx on notifications (recipient_person_id)
  where needs is not null and state = 'open';

-- One open question per key in a workspace, so a later run finds the card instead of asking again.
create unique index notifications_open_key_idx on notifications (workspace_id, key)
  where type = 'question' and state = 'open';

alter table notifications enable row level security;

-- Members read shared rows, and the sender reads a private row. The recipient reads private rows through the backend
-- (service role): people has no select policy for authenticated users, so a join to it would return nothing here.
create policy notifications_select on notifications
  for select to authenticated
  using (
    exists (
      select 1 from workspaces w
      where w.id = notifications.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
    and (notifications.visibility = 'shared' or notifications.sender_user_id = auth.uid())
  );

grant select on table notifications to authenticated;
grant select, insert, update on table notifications to service_role;
