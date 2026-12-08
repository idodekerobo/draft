-- Unread sessions: a marker for the latest finished turn on each session, a per-person "seen through" cursor,
-- and a workspace signal payload that names the listed session that changed.

alter table sessions add column last_turn_settled_seq bigint not null default 0;

update sessions s set last_turn_settled_seq = t.seq
from (select session_id, max(seq) as seq from session_events where kind = 'turn_settled' group by session_id) t
where t.session_id = s.id;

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

-- No old dots at launch: each owner has seen their sessions through the current finished turn.
insert into session_seen (user_id, session_id, workspace_id, seen_through_seq)
select owner_user_id, id, workspace_id, last_turn_settled_seq from sessions
where session_type = 'interactive' and not is_home and deleted_at is null
on conflict do nothing;

-- The workspace signal payload for a session the sessions list shows: interactive, not Home, not deleted.
-- Any other session gets an empty payload, so a teammate cannot follow a private Home session's activity.
-- Call it after the sessions row is updated, so the values are current.
create or replace function listed_session_activity(p_session_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select jsonb_build_object('session_id', s.id, 'last_seq', s.last_seq,
      'last_turn_settled_seq', s.last_turn_settled_seq, 'last_event_at', s.last_event_at)
    from sessions s
    where s.id = p_session_id and s.session_type = 'interactive' and not s.is_home and s.deleted_at is null
  ), '{}'::jsonb);
$$;

revoke all on function listed_session_activity(uuid) from public, anon, authenticated;
grant execute on function listed_session_activity(uuid) to service_role;

-- Records that a person has seen a session through a finished-turn seq. The cursor never moves back, and a seq
-- past the session's last finished turn is capped there. Seq 0 records a first open. Only sessions the sessions
-- list shows can be marked. Returns the stored seen_through_seq, or raises session_not_found.
create or replace function mark_session_seen(p_user_id uuid, p_workspace_id uuid, p_session_id uuid, p_seq bigint)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_last bigint;
  v_seen bigint;
begin
  if p_seq is null or p_seq < 0 then raise exception 'invalid_seq'; end if;
  select last_turn_settled_seq into v_last from sessions
  where id = p_session_id and workspace_id = p_workspace_id
    and session_type = 'interactive' and not is_home and deleted_at is null;
  if not found then raise exception 'session_not_found'; end if;

  insert into session_seen (user_id, session_id, workspace_id, seen_through_seq)
  values (p_user_id, p_session_id, p_workspace_id, least(p_seq, v_last))
  on conflict (user_id, session_id) do update
    set seen_through_seq = greatest(session_seen.seen_through_seq, excluded.seen_through_seq),
        updated_at = now()
  returning seen_through_seq into v_seen;
  return v_seen;
end;
$$;

revoke all on function mark_session_seen(uuid, uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function mark_session_seen(uuid, uuid, uuid, bigint) to service_role;

-- Session status:
--   starting -> live -> ended
--   starting/live --no heartbeat for 60 s--> host_offline --same host heartbeat--> live
--   starting/live/host_offline --the cloud host sleeps--> sleeping --a wake--> starting
-- Idle is not stored. Writes for an ended or sleeping session are rejected. A sleeping session has no
-- run, so a late append from an old host must not set it live.
--
-- Appends a batch of events in order. Seq comes from the session's counter, so
-- it has no gaps. A duplicate source_id is skipped and does not use a seq.
-- open_approval_count goes up for a new permission_request and down for a new permission_resolved.
-- A turn_settled event also moves sessions.last_turn_settled_seq, the marker for unread sessions.
-- The workspace signal names the session only when the sessions list shows it (listed_session_activity).
-- A turn_settled event gets payload.inputIds: the message inputs consumed since the previous turn_settled.
-- Each row is its own insert statement, so the statement trigger would signal once per row.
-- The function turns the trigger off for this transaction and sends one signal for the batch.
create or replace function append_session_events(
  p_session_id uuid,
  p_workspace_id uuid,
  p_host_id text,
  p_events jsonb -- array of {source_id, kind, payload}
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session sessions%rowtype;
  v_event jsonb;
  v_seq bigint;
  v_inserted integer := 0;
  v_count integer;
  v_approvals integer := 0;
  v_payload jsonb;
  v_prev bigint;
  v_settled bigint := 0;
begin
  select * into v_session
  from sessions
  where id = p_session_id and workspace_id = p_workspace_id
  for update;

  if not found then
    raise exception 'session_not_found';
  end if;
  if v_session.status = 'ended' then
    raise exception 'session_ended';
  end if;
  if v_session.status = 'sleeping' then
    raise exception 'session_sleeping';
  end if;
  if v_session.host_id is distinct from p_host_id then
    raise exception 'foreign_host';
  end if;

  v_seq := v_session.last_seq;
  perform set_config('draft.skip_event_signal', 'on', true);

  for v_event in select * from jsonb_array_elements(p_events) loop
    v_payload := coalesce(v_event->'payload', '{}'::jsonb);
    if v_event->>'kind' = 'turn_settled' then
      select coalesce(max(seq), 0) into v_prev from session_events where session_id = p_session_id and kind = 'turn_settled';
      v_payload := v_payload || jsonb_build_object('inputIds', (
        select coalesce(jsonb_agg(id order by consumed_seq), '[]'::jsonb) from session_inputs
        where session_id = p_session_id and kind = 'message' and consumed_seq > v_prev and consumed_seq <= v_seq
      ));
    end if;
    insert into session_events (session_id, workspace_id, seq, source_id, kind, payload)
    values (
      p_session_id, p_workspace_id, v_seq + 1,
      v_event->>'source_id', v_event->>'kind', v_payload
    )
    on conflict (session_id, source_id) do nothing;

    get diagnostics v_count = row_count;
    if v_count > 0 then
      v_seq := v_seq + 1;
      v_inserted := v_inserted + 1;
      if v_event->>'kind' = 'turn_settled' then
        v_settled := v_seq;
      end if;
      if v_event->>'kind' = 'permission_request' then
        v_approvals := v_approvals + 1;
      elsif v_event->>'kind' = 'permission_resolved' then
        v_approvals := v_approvals - 1;
      end if;
    end if;
  end loop;

  if v_inserted > 0 then
    update sessions
    set last_seq = v_seq,
        last_event_at = now(),
        last_seen = now(),
        status = 'live',
        open_approval_count = greatest(0, open_approval_count + v_approvals),
        last_turn_settled_seq = greatest(last_turn_settled_seq, v_settled)
    where id = p_session_id;

    perform broadcast_signal('signals:session:' || p_session_id, 'events', jsonb_build_object('seq', v_seq));
    perform broadcast_signal('signals:workspace:' || p_workspace_id, 'sessions', listed_session_activity(p_session_id));
  end if;

  perform set_config('draft.skip_event_signal', 'off', true);

  return jsonb_build_object('last_seq', v_seq, 'inserted', v_inserted);
end;
$$;

revoke all on function append_session_events(uuid, uuid, text, jsonb) from public;
grant execute on function append_session_events(uuid, uuid, text, jsonb) to service_role;

-- Appends an embedded agent's events (Home) to its session and marks the outbox rows they came from as projected, in one
-- transaction, so a crash can neither lose a projected event nor project one twice.
-- Seq comes from the session's counter, so it has no gaps. A duplicate source_id is skipped and uses no seq.
-- open_approval_count goes up for a new permission_request and down for a new permission_resolved, as for a host's events.
-- A user_message with payload.input_id also settles that input: consumed, at that seq. This is what ties a person's message
-- to its place in the transcript.
-- A turn_settled event also moves sessions.last_turn_settled_seq, the marker for unread sessions.
-- The workspace signal names the session only when the sessions list shows it (listed_session_activity).
-- A turn_settled event gets payload.inputIds: the message inputs consumed since the previous turn_settled. A steered
-- input joins the running turn; a queued one belongs to a later turn.
-- Only a backend-target session takes these; a host-run session's events come from its host (append_session_events).
-- p_outbox_keys are the embedded_agent_state outbox keys these events came from.
create or replace function append_backend_session_events(
  p_session_id uuid,
  p_workspace_id uuid,
  p_events jsonb, -- array of {source_id, kind, payload}
  p_outbox_keys text[]
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session sessions%rowtype;
  v_event jsonb;
  v_seq bigint;
  v_inserted integer := 0;
  v_count integer;
  v_approvals integer := 0;
  v_input uuid;
  v_payload jsonb;
  v_prev bigint;
  v_settled bigint := 0;
begin
  select * into v_session
  from sessions
  where id = p_session_id and workspace_id = p_workspace_id
  for update;

  if not found then
    raise exception 'session_not_found';
  end if;
  if v_session.execution_target <> 'backend' then
    raise exception 'foreign_host';
  end if;
  if v_session.status = 'ended' then
    raise exception 'session_ended';
  end if;

  v_seq := v_session.last_seq;
  perform set_config('draft.skip_event_signal', 'on', true);

  for v_event in select * from jsonb_array_elements(p_events) loop
    v_payload := coalesce(v_event->'payload', '{}'::jsonb);
    if v_event->>'kind' = 'turn_settled' then
      select coalesce(max(seq), 0) into v_prev from session_events where session_id = p_session_id and kind = 'turn_settled';
      v_payload := v_payload || jsonb_build_object('inputIds', (
        select coalesce(jsonb_agg(id order by consumed_seq), '[]'::jsonb) from session_inputs
        where session_id = p_session_id and kind = 'message' and consumed_seq > v_prev and consumed_seq <= v_seq
      ));
    end if;
    insert into session_events (session_id, workspace_id, seq, source_id, kind, payload)
    values (
      p_session_id, p_workspace_id, v_seq + 1,
      v_event->>'source_id', v_event->>'kind', v_payload
    )
    on conflict (session_id, source_id) do nothing;

    get diagnostics v_count = row_count;
    if v_count > 0 then
      v_seq := v_seq + 1;
      v_inserted := v_inserted + 1;
      if v_event->>'kind' = 'turn_settled' then
        v_settled := v_seq;
      end if;
      if v_event->>'kind' = 'permission_request' then
        v_approvals := v_approvals + 1;
      elsif v_event->>'kind' = 'permission_resolved' then
        v_approvals := v_approvals - 1;
      elsif v_event->>'kind' = 'user_message' and v_event->'payload'->>'input_id' is not null then
        begin
          v_input := (v_event->'payload'->>'input_id')::uuid;
          update session_inputs
          set state = 'consumed', consumed_seq = v_seq, reason = null, updated_at = now()
          where id = v_input and session_id = p_session_id and kind = 'message'
            and state in ('queued', 'delivering', 'uncertain');
        exception when invalid_text_representation then
          null;
        end;
      end if;
    end if;
  end loop;

  update embedded_agent_state
  set projected_at = now(), updated_at = now()
  where session_id = p_session_id and kind = 'outbox' and key = any(p_outbox_keys) and projected_at is null;

  if v_inserted > 0 then
    update sessions
    set last_seq = v_seq,
        last_event_at = now(),
        last_seen = now(),
        status = 'live',
        open_approval_count = greatest(0, open_approval_count + v_approvals),
        last_turn_settled_seq = greatest(last_turn_settled_seq, v_settled)
    where id = p_session_id;

    perform broadcast_signal('signals:session:' || p_session_id, 'events', jsonb_build_object('seq', v_seq));
    perform broadcast_signal('signals:workspace:' || p_workspace_id, 'sessions', listed_session_activity(p_session_id));
  end if;

  perform set_config('draft.skip_event_signal', 'off', true);

  return jsonb_build_object('last_seq', v_seq, 'inserted', v_inserted);
end;
$$;

revoke all on function append_backend_session_events(uuid, uuid, jsonb, text[]) from public;
grant execute on function append_backend_session_events(uuid, uuid, jsonb, text[]) to service_role;
