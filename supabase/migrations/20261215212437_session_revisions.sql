-- Revisions on sessions and session inputs, and signals that carry the changed data.
-- An app applies a pushed change only when its revision is newer than the one it holds.

alter table session_inputs add column revision bigint not null default 0;
alter table sessions add column revision bigint not null default 0;

-- Trigger function: raises revision by one on every update. An app applies a pushed change only when its
-- revision is newer than the one it holds, so a late or repeated message cannot undo a newer state.
create or replace function bump_revision()
returns trigger
language plpgsql
as $$
begin
  new.revision := old.revision + 1;
  return new;
end;
$$;

create trigger session_inputs_bump_revision
  before update on session_inputs
  for each row execute function bump_revision();

create trigger sessions_bump_revision
  before update on sessions
  for each row execute function bump_revision();

-- A message, decision, stop or mode change was created, or moved to another state.
-- A message or stop carries its data, so a viewer can show it without a fetch. Other kinds send an empty signal.
-- Text over 20,000 characters is left out; the viewer fetches it.
create or replace function signal_session_inputs()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
begin
  for r in select * from new_rows where kind in ('message', 'stop') loop
    perform public.broadcast_signal('signals:session:' || r.session_id, 'inputs', jsonb_build_object(
      'v', 1,
      'input', jsonb_build_object(
        'id', r.id,
        'kind', r.kind,
        'state', r.state,
        'reason', r.reason,
        'revision', r.revision,
        'author_user_id', r.author_user_id,
        'author_name', r.author_name,
        'text', case when r.kind = 'message' and length(r.payload->>'text') <= 20000 then r.payload->>'text' end,
        'has_attachments', r.kind = 'message' and r.payload ? 'attachment_ids',
        'created_at', r.created_at,
        'consumed_seq', r.consumed_seq,
        'removed', r.dismissed_at is not null
      )
    ));
  end loop;
  for r in select distinct session_id from new_rows where kind not in ('message', 'stop') loop
    perform public.broadcast_signal('signals:session:' || r.session_id, 'inputs');
  end loop;
  return null;
end;
$$;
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
