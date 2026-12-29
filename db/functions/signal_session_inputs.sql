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

revoke all on function signal_session_inputs() from public, anon, authenticated;
grant execute on function signal_session_inputs() to service_role;
