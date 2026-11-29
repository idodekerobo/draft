-- Adds an input to a session's queue. The author is the caller's user id and
-- display name, taken by the backend from the JWT. An ended session takes no input,
-- and a routine session never does: nothing is listening for it.
-- A null p_author_name is filled with the author's display name, or their email.
create or replace function create_session_input_with_id(
  p_session_id uuid,
  p_workspace_id uuid,
  p_author_user_id uuid,
  p_author_name text,
  p_kind text,
  p_payload jsonb,
  p_client_input_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_type text;
  v_row session_inputs%rowtype;
  v_name text;
  v_target text;
  v_owner uuid;
  v_home boolean;
  v_existing session_inputs%rowtype;
  v_queued integer;
  v_chars bigint;
begin
  select s.status, s.session_type, s.execution_target, s.owner_user_id,
         coalesce((to_jsonb(s)->>'is_home')::boolean, false)
    into v_status, v_type, v_target, v_owner, v_home
  from sessions s
  where id = p_session_id and workspace_id = p_workspace_id
  for update;

  if not found then
    raise exception 'session_not_found';
  end if;
  if v_home and v_owner is distinct from p_author_user_id then raise exception 'session_not_found'; end if;
  if p_client_input_id is not null then
    select * into v_existing from session_inputs where id = p_client_input_id;
    if found then
      if v_existing.session_id <> p_session_id or v_existing.workspace_id <> p_workspace_id
        or v_existing.author_user_id <> p_author_user_id or v_existing.kind <> p_kind
        or (v_existing.payload - 'steer') is distinct from (coalesce(p_payload, '{}'::jsonb) - 'steer') then
        raise exception 'input_request_conflict';
      end if;
      return to_jsonb(v_existing) || jsonb_build_object('session_status', v_status, 'execution_target', v_target);
    end if;
  end if;
  if v_type = 'routine' then
    raise exception 'routine_read_only';
  end if;
  if v_status = 'ended' then
    raise exception 'session_ended';
  end if;
  select count(*) filter (where state = 'queued'),
         coalesce(sum(char_length(payload->>'text')) filter (where kind = 'message'), 0)
    into v_queued, v_chars from session_inputs
    where session_id = p_session_id and state in ('queued', 'delivering');
  if p_kind = 'message' and v_chars + coalesce(char_length(p_payload->>'text'), 0) > 4194304 then
    raise exception 'queue_too_large';
  end if;
  if v_queued >= 20 then raise exception 'queue_full'; end if;

  if p_author_name is null then
    select coalesce(display_name, email) into v_name from users where id = p_author_user_id;
  end if;

  insert into session_inputs (id, session_id, workspace_id, author_user_id, author_name, kind, payload)
  values (coalesce(p_client_input_id, gen_random_uuid()), p_session_id, p_workspace_id, p_author_user_id, coalesce(p_author_name, v_name, 'A teammate'), p_kind, coalesce(p_payload, '{}'::jsonb))
  returning * into v_row;

  return to_jsonb(v_row) || jsonb_build_object('session_status', v_status, 'execution_target', v_target);
end;
$$;

revoke all on function create_session_input_with_id(uuid, uuid, uuid, text, text, jsonb, uuid) from public, anon, authenticated;
grant execute on function create_session_input_with_id(uuid, uuid, uuid, text, text, jsonb, uuid) to service_role;
