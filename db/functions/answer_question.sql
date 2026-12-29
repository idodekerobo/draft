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
    'shared', n.recipient_person_id, 'person', v_actor_person
  );
  return jsonb_build_object('ok', true, 'state', 'done', 'changed', true);
end;
$$;

revoke all on function answer_question(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function answer_question(uuid, uuid, uuid, text) to service_role;
