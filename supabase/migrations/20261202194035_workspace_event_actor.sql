-- Who acted on a workspace event. actor_kind is 'person', 'agent' or 'system'. For an agent, agent_run_id is the run
-- and actor_person_id is the person it acted for. A private event is now also readable by its actor person.
alter table workspace_events
  add column actor_kind text not null default 'system' check (actor_kind in ('person', 'agent', 'system')),
  add column actor_person_id uuid,
  add foreign key (actor_person_id, workspace_id) references people(id, workspace_id) on delete set null (actor_person_id);

-- Existing rows: a row with a run was an agent's. Person events (notification actions) were written by the recipient.
update workspace_events e
set actor_kind = 'agent',
    actor_person_id = (
      select pe.id from agent_runs ar
      join people pe on pe.workspace_id = ar.workspace_id and pe.user_id = ar.on_behalf_of_user_id
      where ar.id = e.agent_run_id and ar.workspace_id = e.workspace_id
    )
where e.agent_run_id is not null;

update workspace_events
set actor_kind = 'person', actor_person_id = audience_person_id
where event_type in ('notification_done', 'notification_not_mine', 'notification_undone') and audience_person_id is not null;

drop policy workspace_events_select on workspace_events;
create policy workspace_events_select on workspace_events
  for select to authenticated
  using (
    exists (
      select 1 from workspaces w
      where w.id = workspace_events.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
    and (
      workspace_events.visibility = 'shared'
      or workspace_events.audience_person_id = current_user_person_id(workspace_events.workspace_id)
      or workspace_events.actor_person_id = current_user_person_id(workspace_events.workspace_id)
    )
  );

-- The nine-argument version is replaced, not overloaded.
drop function append_workspace_event(uuid, text, text, uuid, uuid, uuid, jsonb, text, uuid);

-- db/functions/append_workspace_event.sql
-- Allocates the sequence number and inserts in one call, holding the workspace lock until the transaction ends.
-- p_actor_kind: 'person' (p_actor_person_id acted), 'agent' (p_agent_run_id is the run; p_actor_person_id is who it acted for),
-- or 'system' (ingestion, schedulers).
create or replace function append_workspace_event(
  p_workspace_id uuid,
  p_event_type text,
  p_summary text,
  p_agent_run_id uuid default null,
  p_connection_id uuid default null,
  p_context_version_id uuid default null,
  p_payload_json jsonb default '{}',
  p_visibility text default 'shared',
  p_audience_person_id uuid default null,
  p_actor_kind text default 'system',
  p_actor_person_id uuid default null
)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sequence bigint;
begin
  v_sequence := next_workspace_event_sequence(p_workspace_id);
  insert into workspace_events (
    workspace_id, sequence_number, event_type, agent_run_id, connection_id, context_version_id,
    summary, payload_json, occurred_at, visibility, audience_person_id, actor_kind, actor_person_id
  ) values (
    p_workspace_id, v_sequence, p_event_type, p_agent_run_id, p_connection_id, p_context_version_id,
    p_summary, coalesce(p_payload_json, '{}'), now(), p_visibility, p_audience_person_id, p_actor_kind, p_actor_person_id
  );
  return v_sequence;
end;
$$;

revoke all on function append_workspace_event(uuid, text, text, uuid, uuid, uuid, jsonb, text, uuid, text, uuid) from public;
grant execute on function append_workspace_event(uuid, text, text, uuid, uuid, uuid, jsonb, text, uuid, text, uuid) to service_role;

-- db/functions/commit_context_write.sql
-- Writes one new context version if the workspace's current version is still
-- the one the caller read. The caller (TypeScript) has already checked each
-- changed document against the current content and computed the hash, so a
-- 'stale' answer only means another write landed first: read again and retry.
-- A synthesis run writes through here too. Its versions carry the reason 'synthesis'
-- and each adds a context_updated event tied to the run (agent_run_id), like any agent's write.
create or replace function commit_context_write(
  p_workspace_id uuid,
  p_expected_version_id uuid,
  p_documents_json jsonb,
  p_content_hash text,
  p_creation_reason text,
  p_summary text,
  p_agent_run_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current_version_id uuid;
  v_previous_number bigint;
  v_new_version_id uuid;
  v_new_version_number bigint;
  v_next_sequence bigint;
  v_now timestamptz := now();
begin
  if p_creation_reason not in ('seed', 'memory_provision', 'agent_write', 'synthesis') then
    raise exception 'commit_context_write: invalid creation reason %', p_creation_reason;
  end if;

  select current_context_version_id into v_current_version_id
  from workspaces
  where id = p_workspace_id
  for update;

  if not found then
    raise exception 'commit_context_write: workspace % not found', p_workspace_id;
  end if;

  if v_current_version_id is distinct from p_expected_version_id then
    return jsonb_build_object('status', 'stale', 'current_version_id', v_current_version_id);
  end if;

  -- Under the workspace row lock, so two writers cannot pick the same number.
  select coalesce(max(version_number), 0) into v_previous_number
  from workspace_context_versions
  where workspace_id = p_workspace_id;
  v_new_version_number := v_previous_number + 1;

  insert into workspace_context_versions (
    workspace_id, version_number, previous_version_id, documents_json,
    content_hash, creation_reason, summary, agent_run_id
  ) values (
    p_workspace_id, v_new_version_number, v_current_version_id, p_documents_json,
    p_content_hash, p_creation_reason, p_summary, p_agent_run_id
  )
  returning id into v_new_version_id;

  update workspaces
  set current_context_version_id = v_new_version_id
  where id = p_workspace_id;

  -- An agent's or a synthesis run's write is news. Seeding and memory stubs stay out of the feed.
  if p_creation_reason in ('agent_write', 'synthesis') then
    select coalesce(max(sequence_number), 0) + 1 into v_next_sequence
    from workspace_events
    where workspace_id = p_workspace_id;

    -- The actor is the run, and the person the run acted for (null when it acted for no one).
    insert into workspace_events (
      workspace_id, sequence_number, event_type, agent_run_id, context_version_id, summary, payload_json, occurred_at,
      actor_kind, actor_person_id
    ) values (
      p_workspace_id, v_next_sequence, 'context_updated',
      p_agent_run_id,
      v_new_version_id, p_summary,
      jsonb_build_object('agent_run_id', p_agent_run_id), v_now,
      'agent',
      (select pe.id from agent_runs ar join people pe on pe.workspace_id = ar.workspace_id and pe.user_id = ar.on_behalf_of_user_id
       where ar.id = p_agent_run_id and ar.workspace_id = p_workspace_id)
    );
  end if;

  return jsonb_build_object(
    'status', 'committed',
    'new_version_id', v_new_version_id,
    'version_number', v_new_version_number
  );
end;
$$;

revoke all on function commit_context_write(uuid, uuid, jsonb, text, text, text, uuid) from public;
grant execute on function commit_context_write(uuid, uuid, jsonb, text, text, text, uuid) to service_role;

-- db/functions/finalize_synthesis_run.sql
-- Ends a synthesis run whose documents were already written through context.write.
-- The context versions and their events exist by now; this only records how the run
-- ended: status, outcome, summary, the hash of what the context became, and any
-- questions for people. A no_change run adds its no_change event here.
create or replace function finalize_synthesis_run(
  p_run_id uuid,
  p_outcome text,
  p_summary text,
  p_result_hash text,
  p_needs_input_json jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_run agent_runs%rowtype;
  v_next_sequence bigint;
  v_now timestamptz := now();
begin
  if p_outcome not in ('changed', 'no_change') then
    raise exception 'finalize_synthesis_run: invalid outcome %', p_outcome;
  end if;

  select * into v_run
  from agent_runs
  where id = p_run_id and kind = 'synthesis'
  for update;

  if not found then
    raise exception 'finalize_synthesis_run: run % not found', p_run_id;
  end if;

  if v_run.status <> 'running' then
    raise exception 'finalize_synthesis_run: run % has status %, expected running',
      p_run_id, v_run.status;
  end if;

  if p_outcome = 'no_change' then
    -- Under the workspace row lock, so no gap or collision in the sequence.
    perform 1 from workspaces where id = v_run.workspace_id for update;

    select coalesce(max(sequence_number), 0) + 1 into v_next_sequence
    from workspace_events
    where workspace_id = v_run.workspace_id;

    insert into workspace_events (
      workspace_id, sequence_number, event_type, agent_run_id,
      context_version_id, summary, occurred_at, actor_kind
    ) values (
      v_run.workspace_id, v_next_sequence, 'no_change', p_run_id,
      null, p_summary, v_now, 'agent'
    );
  end if;

  update agent_runs
  set status = 'succeeded',
      outcome = p_outcome,
      summary = p_summary,
      result_hash = p_result_hash,
      needs_input_json = p_needs_input_json,
      completed_at = v_now
  where id = p_run_id;

  return jsonb_build_object('status', 'succeeded', 'outcome', p_outcome);
end;
$$;

revoke all on function finalize_synthesis_run(uuid, text, text, text, jsonb) from public;
grant execute on function finalize_synthesis_run(uuid, text, text, text, jsonb) to service_role;

-- db/functions/act_on_notification.sql
-- Marks a notification done or not mine, or undoes that, and records it in the workspace history. One transaction.
-- Not mine also asks the routine owner (the notification's sender) to reassign the to-do.
create or replace function act_on_notification(
  p_workspace_id uuid,
  p_notification_id uuid,
  p_actor_user_id uuid,
  p_action text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n notifications%rowtype;
  v_actor_person uuid;
  v_actor_name text;
  v_identity jsonb;
  v_owner_person uuid;
  v_reassign uuid;
  v_reassign_state text;
  v_event text;
  v_key text;
begin
  if p_action not in ('done', 'not_mine', 'undo') then
    return jsonb_build_object('ok', false, 'code', 'invalid_action');
  end if;

  select * into n from notifications
  where id = p_notification_id and workspace_id = p_workspace_id
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  select id, display_name into v_actor_person, v_actor_name from people
  where workspace_id = p_workspace_id and user_id = p_actor_user_id;
  if v_actor_person is distinct from n.recipient_person_id then
    return jsonb_build_object('ok', false, 'code', 'not_recipient');
  end if;
  if not n.needs_action then
    return jsonb_build_object('ok', false, 'code', 'not_actionable');
  end if;

  select jsonb_build_object('provider', provider, 'externalId', external_id, 'status', status) into v_identity
  from person_identities where id = n.matched_identity_id and workspace_id = p_workspace_id;

  if p_action = 'done' then
    if n.state = 'done' then
      return jsonb_build_object('ok', true, 'state', 'done', 'changed', false);
    end if;
    if n.state <> 'open' then
      return jsonb_build_object('ok', false, 'code', 'already_acted', 'state', n.state);
    end if;
    update notifications set state = 'done', acted_at = now() where id = n.id;
    v_event := 'notification_done';

  elsif p_action = 'not_mine' then
    if n.kind <> 'todo_routed' then
      return jsonb_build_object('ok', false, 'code', 'not_actionable');
    end if;
    if n.state = 'not_mine' then
      return jsonb_build_object('ok', true, 'state', 'not_mine', 'changed', false);
    end if;
    if n.state <> 'open' then
      return jsonb_build_object('ok', false, 'code', 'already_acted', 'state', n.state);
    end if;
    update notifications set state = 'not_mine', acted_at = now() where id = n.id;
    v_event := 'notification_not_mine';

    select id into v_owner_person from people where workspace_id = p_workspace_id and user_id = n.sender_user_id;
    if v_owner_person is not null then
      v_key := 'reassign:' || n.id || ':' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS');
      insert into notifications (
        workspace_id, recipient_person_id, sender_user_id, kind, subject, body_text, visibility,
        needs_action, ref_type, ref_id, agent_run_id, scheduled_task_id, idempotency_key, content_hash
      ) values (
        p_workspace_id, v_owner_person, null, 'todo_reassign',
        left('Reassign: ' || n.subject, 200),
        coalesce(v_actor_name, 'A teammate') || ' says this to-do is not theirs. Pick who should get it.',
        'private', true, 'notification', n.id::text, n.agent_run_id, n.scheduled_task_id, v_key, md5(v_key)
      ) returning id into v_reassign;
    end if;

  else
    if n.state = 'open' then
      return jsonb_build_object('ok', true, 'state', 'open', 'changed', false);
    end if;
    if n.state not in ('done', 'not_mine') then
      return jsonb_build_object('ok', false, 'code', 'stale_undo', 'state', n.state);
    end if;
    if n.state = 'not_mine' then
      select id, state into v_reassign, v_reassign_state from notifications
      where workspace_id = p_workspace_id and kind = 'todo_reassign' and ref_type = 'notification' and ref_id = n.id::text
        and state <> 'retracted'
      order by created_at desc limit 1;
      -- The owner already acted on the reassign card, so the original cannot be taken back.
      if v_reassign is not null and v_reassign_state <> 'open' then
        return jsonb_build_object('ok', false, 'code', 'stale_undo', 'state', n.state);
      end if;
      if v_reassign is not null then
        update notifications set state = 'retracted', acted_at = now() where id = v_reassign;
      end if;
    end if;
    update notifications set state = 'open', acted_at = null where id = n.id;
    v_event := 'notification_undone';
  end if;

  perform append_workspace_event(
    p_workspace_id, v_event, left(n.subject, 200), n.agent_run_id, null, null,
    jsonb_build_object(
      'notificationId', n.id, 'kind', n.kind, 'recipientPersonId', n.recipient_person_id,
      'matchedIdentity', v_identity, 'reassignNotificationId', v_reassign
    ),
    'private', n.recipient_person_id, 'person', v_actor_person
  );

  return jsonb_build_object(
    'ok', true, 'changed', true, 'reassignNotificationId', v_reassign,
    'state', case p_action when 'done' then 'done' when 'not_mine' then 'not_mine' else 'open' end
  );
end;
$$;

revoke all on function act_on_notification(uuid, uuid, uuid, text) from public;
grant execute on function act_on_notification(uuid, uuid, uuid, text) to service_role;

