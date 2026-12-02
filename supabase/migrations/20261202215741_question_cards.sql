-- Question cards: an agent asks one person a question through people.notify. The card stays open until the person
-- answers it, or until a later run settles it from sources. A person's answer always wins.
alter table notifications drop constraint if exists notifications_kind_check;
alter table notifications add constraint notifications_kind_check
  check (kind in ('message', 'todo_routed', 'run_result', 'connection_attention', 'identity_proposed', 'todo_reassign', 'question'));

alter table notifications
  add column question_key text check (question_key is null or question_key ~ '^[a-z0-9_.-]{3,120}$'),
  add column answer text check (answer is null or char_length(answer) between 1 and 2000),
  -- person: the recipient answered. evidence: a run settled it and cited sources (answer_evidence).
  add column answered_by text check (answered_by in ('person', 'evidence')),
  add column answer_evidence jsonb,
  add constraint notifications_question_key_kind check (question_key is null or kind = 'question');

-- One open question per key in a workspace, so a later run finds the card instead of asking again.
create unique index notifications_open_question_key_idx on notifications (workspace_id, question_key)
  where kind = 'question' and state = 'open';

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
  if n.kind <> 'question' then return jsonb_build_object('ok', false, 'code', 'not_actionable'); end if;

  select id into v_actor_person from people where workspace_id = p_workspace_id and user_id = p_actor_user_id;
  if v_actor_person is distinct from n.recipient_person_id then return jsonb_build_object('ok', false, 'code', 'not_recipient'); end if;

  if n.state = 'done' and n.answered_by = 'person' then
    return jsonb_build_object('ok', false, 'code', 'already_acted', 'state', n.state);
  end if;
  if n.state not in ('open', 'done') then
    return jsonb_build_object('ok', false, 'code', 'already_acted', 'state', n.state);
  end if;

  update notifications
  set state = 'done', answer = p_answer, answered_by = 'person', acted_at = now()
  where id = n.id;

  -- The summary carries no answer text. The payload does, so the next run can apply it.
  perform append_workspace_event(
    p_workspace_id, 'question_answered', 'Question answered', n.agent_run_id, null, null,
    jsonb_build_object('notificationId', n.id, 'questionKey', n.question_key, 'answer', p_answer),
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
  p_question_key text,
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
  where workspace_id = p_workspace_id and kind = 'question' and question_key = p_question_key and state = 'open'
  for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'no_open_question'); end if;

  update notifications
  set state = 'done', answer = p_answer, answered_by = 'evidence', answer_evidence = p_evidence, acted_at = now()
  where id = n.id;

  select pe.id into v_for_person from agent_runs ar
  join people pe on pe.workspace_id = ar.workspace_id and pe.user_id = ar.on_behalf_of_user_id
  where ar.id = p_agent_run_id and ar.workspace_id = p_workspace_id;

  perform append_workspace_event(
    p_workspace_id, 'question_settled', 'Question settled from sources', p_agent_run_id, null, null,
    jsonb_build_object('notificationId', n.id, 'questionKey', n.question_key, 'evidence', p_evidence),
    'private', n.recipient_person_id, 'agent', v_for_person
  );
  return jsonb_build_object('ok', true, 'notificationId', n.id);
end;
$$;

revoke all on function settle_question(uuid, text, text, jsonb, uuid) from public;
grant execute on function settle_question(uuid, text, text, jsonb, uuid) to service_role;
