-- Short lease so two onboarding imports cannot ingest the same connection at once.
create or replace function public.claim_connection_meeting_import(
  p_connection_id uuid,
  p_operation_id text,
  p_lease_until timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cursor jsonb;
  v_meetings jsonb;
  v_lease text;
  v_owner text;
begin
  select cursor_json into v_cursor
  from public.connections
  where id = p_connection_id
  for update;

  if not found then
    raise exception 'connection_not_found';
  end if;

  v_meetings := coalesce(v_cursor -> 'recent_meetings', '{}'::jsonb);
  v_lease := v_meetings ->> 'lease_until';
  v_owner := v_meetings ->> 'operation_id';

  if v_lease is not null
     and v_lease::timestamptz > now()
     and v_owner is distinct from p_operation_id
  then
    return jsonb_build_object('claimed', false, 'recent_meetings', v_meetings);
  end if;

  v_meetings := v_meetings || jsonb_build_object(
    'operation_id', p_operation_id,
    'lease_until', p_lease_until,
    'status', 'running'
  );
  v_cursor := jsonb_set(coalesce(v_cursor, '{}'::jsonb), '{recent_meetings}', v_meetings, true);

  update public.connections
  set cursor_json = v_cursor
  where id = p_connection_id;

  return jsonb_build_object('claimed', true, 'recent_meetings', v_meetings);
end;
$$;

revoke all on function public.claim_connection_meeting_import(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_connection_meeting_import(uuid, text, timestamptz) to service_role;
