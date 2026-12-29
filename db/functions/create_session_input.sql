-- Adds an input to a session's queue. The author is the caller's user id and
-- display name, taken by the backend from the JWT. An ended session takes no input,
-- and a routine session never does: nothing is listening for it.
-- A null p_author_name is filled with the author's display name, or their email.
-- A Home session takes input only from its owner; anyone else sees it as not found.
-- An optional request id makes a retry safe: a repeat returns the input the first call made.
create or replace function create_session_input(
  p_session_id uuid,
  p_workspace_id uuid,
  p_author_user_id uuid,
  p_author_name text,
  p_kind text,
  p_payload jsonb,
  p_request_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_type text;
  v_home boolean;
  v_owner uuid;
  v_row session_inputs%rowtype;
  v_name text;
begin
  select status, session_type, is_home, owner_user_id into v_status, v_type, v_home, v_owner
  from sessions
  where id = p_session_id and workspace_id = p_workspace_id
  for share;

  if not found then
    raise exception 'session_not_found';
  end if;
  if v_home and v_owner is distinct from p_author_user_id then
    raise exception 'session_not_found';
  end if;

  if p_request_id is not null then
    select * into v_row from session_inputs where session_id = p_session_id and request_id = p_request_id;
    if found then
      return to_jsonb(v_row);
    end if;
  end if;

  if v_type = 'routine' then
    raise exception 'routine_read_only';
  end if;
  if v_status = 'ended' then
    raise exception 'session_ended';
  end if;
  if p_kind = 'stop' then
    perform pg_advisory_xact_lock(hashtextextended(p_session_id::text || ':stop', 0));
    select * into v_row from session_inputs
    where session_id = p_session_id and kind = 'stop' and state in ('queued', 'delivering')
    order by created_at, id limit 1;
    if found then return to_jsonb(v_row); end if;
  end if;

  if (select count(*) from session_inputs
      where session_id = p_session_id and state = 'queued') >= 20 then
    raise exception 'queue_full';
  end if;

  if p_author_name is null then
    select coalesce(display_name, email) into v_name from users where id = p_author_user_id;
  end if;

  insert into session_inputs (session_id, workspace_id, author_user_id, author_name, kind, payload, request_id)
  values (p_session_id, p_workspace_id, p_author_user_id, coalesce(p_author_name, v_name, 'A teammate'), p_kind, coalesce(p_payload, '{}'::jsonb), p_request_id)
  on conflict (session_id, request_id) where request_id is not null do nothing
  returning * into v_row;

  if v_row.id is null then
    select * into v_row from session_inputs where session_id = p_session_id and request_id = p_request_id;
  end if;

  return to_jsonb(v_row);
end;
$$;

revoke all on function create_session_input(uuid, uuid, uuid, text, text, jsonb, text) from public, anon, authenticated;
grant execute on function create_session_input(uuid, uuid, uuid, text, text, jsonb, text) to service_role;
