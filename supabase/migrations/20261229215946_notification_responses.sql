-- One function writes every change to a notification. The rules move into the backend. The earlier functions stay
-- until the backend that calls them is replaced; a later migration drops them.

-- Writes one change to a notification and its workspace event, together or not at all. It decides nothing: the backend
-- (notify/inbox/respond.ts) applies the rules. It only refuses when the card left the state those rules were checked in.
-- p_event: {type, summary, payload, visibility, actorKind, actorPersonId, agentRunId}.
-- p_new_card opens a reassign card with the change; p_retract_card_id withdraws one that is still open.
create or replace function apply_notification_change(
  p_workspace_id uuid,
  p_notification_id uuid,
  p_expected_state text,
  p_state text,
  p_payload jsonb,
  p_event jsonb,
  p_new_card jsonb default null,
  p_retract_card_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n notifications%rowtype;
  v_card uuid;
begin
  select * into n from notifications where id = p_notification_id and workspace_id = p_workspace_id for update;
  if not found or n.state <> p_expected_state then return jsonb_build_object('ok', false); end if;

  -- First, so a card someone already acted on stops the whole change before anything is written.
  if p_retract_card_id is not null then
    update notifications set state = 'retracted', acted_at = now()
    where id = p_retract_card_id and workspace_id = p_workspace_id and state = 'open';
    if not found then return jsonb_build_object('ok', false); end if;
  end if;

  if p_new_card is not null then
    insert into notifications (
      workspace_id, recipient_person_id, sender_user_id, type, subject, body_text, visibility,
      needs, ref_type, ref_id, agent_run_id, scheduled_task_id, idempotency_key, content_hash
    ) values (
      p_workspace_id, (p_new_card ->> 'recipientPersonId')::uuid, null, 'todo_reassign',
      p_new_card ->> 'subject', p_new_card ->> 'text', 'private', 'choose', 'notification', n.id::text,
      n.agent_run_id, n.scheduled_task_id, p_new_card ->> 'key', md5(p_new_card ->> 'key')
    ) returning id into v_card;
  end if;

  update notifications
  set state = p_state, payload = p_payload, acted_at = case when p_state = 'open' then null else now() end
  where id = n.id;

  perform append_workspace_event(
    p_workspace_id, p_event ->> 'type', p_event ->> 'summary', (p_event ->> 'agentRunId')::uuid, null, null,
    (p_event -> 'payload') || case when v_card is null then '{}'::jsonb else jsonb_build_object('reassignNotificationId', v_card) end,
    p_event ->> 'visibility', n.recipient_person_id, p_event ->> 'actorKind', (p_event ->> 'actorPersonId')::uuid
  );
  return jsonb_build_object('ok', true, 'newCardId', v_card);
end;
$$;

revoke all on function apply_notification_change(uuid, uuid, text, text, jsonb, jsonb, jsonb, uuid) from public;
grant execute on function apply_notification_change(uuid, uuid, text, text, jsonb, jsonb, jsonb, uuid) to service_role;
