-- A session row changed in a way a viewer can see. The host's heartbeat updates last_seen every 20 s,
-- and appends bump last_seq and last_event_at; those are left out, because new events signal already.
-- The session topic carries the changed fields, with the row's revision. The list is allowed fields only.
create or replace function signal_session_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.broadcast_signal('signals:session:' || new.id, 'session', jsonb_build_object(
    'v', 1,
    'session', jsonb_build_object(
      'id', new.id,
      'revision', new.revision,
      'status', new.status,
      'waking', new.waking,
      'attempt_started_at', new.attempt_started_at,
      'title', new.title,
      'model', new.model,
      'reasoning_effort', new.reasoning_effort,
      'permission_mode', new.permission_mode,
      'approval_mode', new.approval_mode,
      'last_seq', new.last_seq,
      'last_turn_settled_seq', new.last_turn_settled_seq,
      'open_approval_count', new.open_approval_count,
      'end_reason', new.end_reason,
      'host_name', new.host_name,
      'last_failure', new.last_failure,
      'raw_uploaded_at', new.raw_uploaded_at,
      'harness_version', new.harness_version,
      'deleted', new.deleted_at is not null
    )
  ));
  perform public.broadcast_signal('signals:workspace:' || new.workspace_id, 'sessions');
  return null;
end;
$$;

revoke all on function signal_session_row() from public, anon, authenticated;
grant execute on function signal_session_row() to service_role;
