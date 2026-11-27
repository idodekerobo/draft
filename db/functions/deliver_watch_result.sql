-- Settles a watch with the target's result and queues it for the watcher as a message from Draft. Returns the new
-- input, or null when the watch is no longer active or the watcher has ended. A cancellation wins over a delivery.
create or replace function deliver_watch_result(p_watch_id uuid, p_result jsonb, p_text text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_watch session_watches%rowtype;
  v_watcher sessions%rowtype;
  v_input session_inputs%rowtype;
begin
  select * into v_watch from session_watches where id = p_watch_id for update;
  if not found or v_watch.status <> 'active' then
    return null;
  end if;

  select * into v_watcher from sessions where id = v_watch.watcher_session_id;
  if not found or v_watcher.status = 'ended' then
    update session_watches set status = 'cancelled', settled_at = now() where id = v_watch.id;
    return null;
  end if;

  insert into session_inputs (session_id, workspace_id, author_user_id, author_name, kind, payload, request_id)
  values (
    v_watcher.id, v_watch.workspace_id, v_watcher.owner_user_id, 'Draft', 'message',
    jsonb_build_object(
      'text', p_text, 'steer', false,
      'source', jsonb_build_object('type', 'watch_result', 'watchId', v_watch.id, 'childSessionId', v_watch.target_session_id)
    ),
    'watch:' || v_watch.id
  )
  on conflict (session_id, request_id) where request_id is not null do nothing;
  select * into v_input from session_inputs where session_id = v_watcher.id and request_id = 'watch:' || v_watch.id;

  update session_watches
  set status = 'delivered', result = p_result, delivered_input_id = v_input.id, settled_at = now()
  where id = v_watch.id;

  return to_jsonb(v_input);
end;
$$;

revoke all on function deliver_watch_result(uuid, jsonb, text) from public;
grant execute on function deliver_watch_result(uuid, jsonb, text) to service_role;
