-- Creates the session and its first queued message together. A retry returns the
-- original row; a changed owner, workspace or start intent cannot reuse its id.
create or replace function create_interactive_session(p_session jsonb, p_first_message text, p_fingerprint text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_session sessions%rowtype;
  v_id uuid := (p_session->>'id')::uuid;
  v_workspace uuid := (p_session->>'workspace_id')::uuid;
  v_owner uuid := (p_session->>'owner_user_id')::uuid;
  v_first_input_id uuid := gen_random_uuid();
begin
  if p_fingerprint is null or length(p_fingerprint) <> 64 then raise exception 'start_request_conflict'; end if;
  insert into sessions (
    id, workspace_id, owner_user_id, host_id, host_name, folder_name, git_remote,
    harness, harness_version, model, reasoning_effort, native_session_id, previous_session_id,
    permission_mode, approval_mode, execution_target, adapter_id, status, seed, title, start_request, cloud_environment_id
  ) values (
    v_id, v_workspace, v_owner, p_session->>'host_id', p_session->>'host_name',
    p_session->>'folder_name', p_session->>'git_remote', p_session->>'harness',
    p_session->>'harness_version', p_session->>'model', p_session->>'reasoning_effort',
    p_session->>'native_session_id', (p_session->>'previous_session_id')::uuid,
    p_session->>'permission_mode', p_session->>'approval_mode', p_session->>'execution_target',
    p_session->>'adapter_id', 'starting', p_session->'seed', p_session->>'title',
    jsonb_build_object('fingerprint', p_fingerprint, 'first_input_id', v_first_input_id),
    (p_session->>'cloud_environment_id')::uuid
  ) on conflict (id) do nothing returning * into v_session;
  if not found then
    select * into v_session from sessions where id = v_id for update;
    if not found or v_session.deleted_at is not null or v_session.workspace_id <> v_workspace
      or v_session.owner_user_id <> v_owner
      or v_session.start_request->>'fingerprint' is distinct from p_fingerprint then
      raise exception 'start_request_conflict';
    end if;
    return jsonb_build_object('session', to_jsonb(v_session), 'created', false);
  end if;
  if p_first_message is not null then
    perform create_session_input_with_id(v_id, v_workspace, v_owner, null, 'message',
      jsonb_build_object('text', p_first_message), v_first_input_id);
  end if;
  return jsonb_build_object('session', to_jsonb(v_session), 'created', true);
end;
$$;
revoke all on function create_interactive_session(jsonb, text, text) from public, anon, authenticated;
grant execute on function create_interactive_session(jsonb, text, text) to service_role;
