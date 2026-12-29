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
    'shared', n.recipient_person_id, 'agent', v_for_person
  );
  return jsonb_build_object('ok', true, 'notificationId', n.id);
end;
$$;

revoke all on function settle_question(uuid, text, text, jsonb, uuid) from public, anon, authenticated;
grant execute on function settle_question(uuid, text, text, jsonb, uuid) to service_role;
