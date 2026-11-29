-- A watch result that says an outcome is not known is rechecked under the locks, so a turn that settled meanwhile wins.
drop function deliver_watch_result(uuid, jsonb, text);

-- Settles a watch with the target's result and queues it for the watcher as a message from Draft. Returns the new
-- input, or null when the watch is no longer active, the watcher has ended, or a recheck below says the result is stale.
-- A cancellation wins over a delivery.
-- p_expect: 'uncertain' or 'unknown' for a result that says the outcome is not known. It is rechecked here, under the
-- locks, so a turn that settled after the caller looked wins: the result is refused if the turn_settled that names the
-- watched input exists, or, for 'uncertain', if the input is no longer uncertain. A settled turn also keeps a late
-- transcript from changing a closed watch: the watch is delivered once, and never again.
-- Lock order (everywhere): watch, then target session (share), then watcher session (share), then the input insert. The
-- append of events and the sleep take a session FOR UPDATE and no watch, and the input insert takes the watcher's session
-- the way create_session_input does, so none of them can wait on each other in a circle.
create or replace function deliver_watch_result(p_watch_id uuid, p_result jsonb, p_text text, p_expect text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_watch session_watches%rowtype;
  v_target sessions%rowtype;
  v_watcher sessions%rowtype;
  v_input session_inputs%rowtype;
  v_target_input session_inputs%rowtype;
begin
  select * into v_watch from session_watches where id = p_watch_id for update;
  if not found or v_watch.status <> 'active' then
    return null;
  end if;

  select * into v_target from sessions where id = v_watch.target_session_id for share;
  select * into v_watcher from sessions where id = v_watch.watcher_session_id for share;
  if not found or v_watcher.status = 'ended' then
    update session_watches set status = 'cancelled', settled_at = now() where id = v_watch.id;
    return null;
  end if;

  if p_expect in ('uncertain', 'unknown') then
    if exists (
      select 1 from session_events
      where session_id = v_watch.target_session_id and kind = 'turn_settled'
        and payload->'inputIds' @> to_jsonb(v_watch.target_input_id::text)
    ) then
      return null;
    end if;
    select * into v_target_input from session_inputs where id = v_watch.target_input_id;
    if p_expect = 'uncertain' and (not found or v_target_input.state <> 'uncertain') then
      return null;
    end if;
    if p_expect = 'unknown' and (v_target.status <> 'sleeping' or v_target_input.consumed_seq is null) then
      return null;
    end if;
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

revoke all on function deliver_watch_result(uuid, jsonb, text, text) from public;
grant execute on function deliver_watch_result(uuid, jsonb, text, text) to service_role;
