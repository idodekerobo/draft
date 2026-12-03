-- needs replaces needs_action: what the recipient must do (ack, answer or choose), null when nothing waits on them.
-- payload holds what only some types carry, in place of matched_identity_id, answer, answered_by and answer_evidence.
alter table notifications add column needs text check (needs in ('ack', 'answer', 'choose'));
update notifications
set needs = case type when 'question' then 'answer' when 'identity_proposed' then 'choose' when 'todo_reassign' then 'choose' else 'ack' end
where needs_action;

alter table notifications add column payload jsonb not null default '{}';
update notifications
set payload = jsonb_strip_nulls(jsonb_build_object(
  'matchedIdentityId', matched_identity_id, 'answer', answer, 'answeredBy', answered_by, 'evidence', answer_evidence));

drop index notifications_needs_action_idx;
alter table notifications drop column needs_action, drop column matched_identity_id,
  drop column answer, drop column answered_by, drop column answer_evidence;
create index notifications_needs_idx on notifications (recipient_person_id) where needs is not null and state = 'open';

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
  if n.needs is null then
    return jsonb_build_object('ok', false, 'code', 'not_actionable');
  end if;

  select jsonb_build_object('provider', provider, 'externalId', external_id, 'status', status) into v_identity
  from person_identities where id = (n.payload ->> 'matchedIdentityId')::uuid and workspace_id = p_workspace_id;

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
    if n.type <> 'todo_routed' then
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
        workspace_id, recipient_person_id, sender_user_id, type, subject, body_text, visibility,
        needs, ref_type, ref_id, agent_run_id, scheduled_task_id, idempotency_key, content_hash
      ) values (
        p_workspace_id, v_owner_person, null, 'todo_reassign',
        left('Reassign: ' || n.subject, 200),
        coalesce(v_actor_name, 'A teammate') || ' says this to-do is not theirs. Pick who should get it.',
        'private', 'choose', 'notification', n.id::text, n.agent_run_id, n.scheduled_task_id, v_key, md5(v_key)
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
      where workspace_id = p_workspace_id and type = 'todo_reassign' and ref_type = 'notification' and ref_id = n.id::text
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
      'notificationId', n.id, 'type', n.type, 'recipientPersonId', n.recipient_person_id,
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

-- The recipient answers an open question, or replaces an answer a run settled from evidence. Their answer is final.
create or replace function answer_question(
  p_workspace_id uuid,
  p_notification_id uuid,
  p_actor_user_id uuid,
  p_answer text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n notifications%rowtype;
  v_actor_person uuid;
begin
  select * into n from notifications where id = p_notification_id and workspace_id = p_workspace_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if n.type <> 'question' then return jsonb_build_object('ok', false, 'code', 'not_actionable'); end if;

  select id into v_actor_person from people where workspace_id = p_workspace_id and user_id = p_actor_user_id;
  if v_actor_person is distinct from n.recipient_person_id then return jsonb_build_object('ok', false, 'code', 'not_recipient'); end if;

  if char_length(p_answer) not between 1 and 2000 then return jsonb_build_object('ok', false, 'code', 'invalid_answer'); end if;
  if n.state = 'done' and n.payload ->> 'answeredBy' = 'person' then
    return jsonb_build_object('ok', false, 'code', 'already_acted', 'state', n.state);
  end if;
  if n.state not in ('open', 'done') then
    return jsonb_build_object('ok', false, 'code', 'already_acted', 'state', n.state);
  end if;

  update notifications
  set state = 'done', payload = payload || jsonb_build_object('answer', p_answer, 'answeredBy', 'person'), acted_at = now()
  where id = n.id;

  -- The summary carries no answer text. The payload does, so the next run can apply it.
  perform append_workspace_event(
    p_workspace_id, 'question_answered', 'Question answered', n.agent_run_id, null, null,
    jsonb_build_object('notificationId', n.id, 'key', n.key, 'answer', p_answer),
    'private', n.recipient_person_id, 'person', v_actor_person
  );
  return jsonb_build_object('ok', true, 'state', 'done', 'changed', true);
end;
$$;

revoke all on function answer_question(uuid, uuid, uuid, text) from public;
grant execute on function answer_question(uuid, uuid, uuid, text) to service_role;

-- A run settles an open question from sources and cites them. It cannot touch a question a person answered.
create or replace function settle_question(
  p_workspace_id uuid,
  p_key text,
  p_answer text,
  p_evidence jsonb,
  p_agent_run_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n notifications%rowtype;
  v_for_person uuid;
begin
  select * into n from notifications
  where workspace_id = p_workspace_id and type = 'question' and key = p_key and state = 'open'
  for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'no_open_question'); end if;

  update notifications
  set state = 'done', payload = payload || jsonb_build_object('answer', p_answer, 'answeredBy', 'evidence', 'evidence', p_evidence), acted_at = now()
  where id = n.id;

  select pe.id into v_for_person from agent_runs ar
  join people pe on pe.workspace_id = ar.workspace_id and pe.user_id = ar.on_behalf_of_user_id
  where ar.id = p_agent_run_id and ar.workspace_id = p_workspace_id;

  perform append_workspace_event(
    p_workspace_id, 'question_settled', 'Question settled from sources', p_agent_run_id, null, null,
    jsonb_build_object('notificationId', n.id, 'key', n.key, 'evidence', p_evidence),
    'private', n.recipient_person_id, 'agent', v_for_person
  );
  return jsonb_build_object('ok', true, 'notificationId', n.id);
end;
$$;

revoke all on function settle_question(uuid, text, text, jsonb, uuid) from public;
grant execute on function settle_question(uuid, text, text, jsonb, uuid) to service_role;
