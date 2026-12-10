-- Per-person state for a session. session_seen becomes session_viewer_state and gains pinned_at, so a person can pin
-- a session. A row can now exist for a pin alone, so seen_through_seq and first_opened_at are null until the first open.

alter table session_seen rename to session_viewer_state;
alter index session_seen_session_idx rename to session_viewer_state_session_idx;
alter policy session_seen_select on session_viewer_state rename to session_viewer_state_select;

alter table session_viewer_state
  alter column seen_through_seq drop not null,
  alter column seen_through_seq drop default,
  alter column first_opened_at drop not null,
  alter column first_opened_at drop default,
  add column pinned_at timestamptz;

create or replace function mark_session_seen(p_user_id uuid, p_workspace_id uuid, p_session_id uuid, p_seq bigint)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_last bigint;
  v_seen bigint;
begin
  if p_seq is null or p_seq < 0 then raise exception 'invalid_seq'; end if;
  select last_turn_settled_seq into v_last from sessions
  where id = p_session_id and workspace_id = p_workspace_id
    and session_type = 'interactive' and not is_home and deleted_at is null;
  if not found then raise exception 'session_not_found'; end if;

  insert into session_viewer_state (user_id, session_id, workspace_id, seen_through_seq, first_opened_at)
  values (p_user_id, p_session_id, p_workspace_id, least(p_seq, v_last), now())
  on conflict (user_id, session_id) do update
    set seen_through_seq = greatest(session_viewer_state.seen_through_seq, excluded.seen_through_seq),
        first_opened_at = coalesce(session_viewer_state.first_opened_at, now()),
        updated_at = now()
  returning seen_through_seq into v_seen;
  return v_seen;
end;
$$;

revoke all on function mark_session_seen(uuid, uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function mark_session_seen(uuid, uuid, uuid, bigint) to service_role;

create or replace function set_session_pinned(p_user_id uuid, p_workspace_id uuid, p_session_id uuid, p_pinned boolean)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pinned_at timestamptz;
begin
  perform 1 from sessions
  where id = p_session_id and workspace_id = p_workspace_id
    and session_type = 'interactive' and not is_home and deleted_at is null;
  if not found then raise exception 'session_not_found'; end if;

  if p_pinned then
    insert into session_viewer_state (user_id, session_id, workspace_id, pinned_at)
    values (p_user_id, p_session_id, p_workspace_id, now())
    on conflict (user_id, session_id) do update
      set pinned_at = coalesce(session_viewer_state.pinned_at, now()), updated_at = now()
    returning pinned_at into v_pinned_at;
  else
    update session_viewer_state set pinned_at = null, updated_at = now()
    where user_id = p_user_id and session_id = p_session_id and pinned_at is not null;
  end if;
  return v_pinned_at;
end;
$$;

revoke all on function set_session_pinned(uuid, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function set_session_pinned(uuid, uuid, uuid, boolean) to service_role;
