-- Draft-hosted sessions (desktop, web, cloud) are captured as coding sessions after they go idle.
-- captured_through is the raw upload time that was last captured, so a resumed session is captured again.
alter table sessions add column captured_through timestamptz;

-- The sessions that have a raw transcript newer than their last capture and have been idle since before p_idle_before.
-- Routine runs and Home conversations are not coding sessions.
create or replace function sessions_to_capture(p_idle_before timestamptz, p_limit integer)
returns table (
  id uuid,
  workspace_id uuid,
  owner_user_id uuid,
  harness text,
  native_session_id text,
  folder_name text,
  started_at timestamptz,
  raw_uploaded_at timestamptz,
  status text
)
language sql
stable
security definer
set search_path = public
as $$
  select s.id, s.workspace_id, s.owner_user_id, s.harness, s.native_session_id, s.folder_name, s.started_at, s.raw_uploaded_at, s.status
  from sessions s
  where s.session_type = 'interactive'
    and not s.is_home
    and s.deleted_at is null
    and s.native_session_id is not null
    and s.raw_uploaded_at is not null
    and coalesce(s.last_event_at, s.raw_uploaded_at) <= p_idle_before
    and (s.captured_through is null or s.captured_through < s.raw_uploaded_at)
  order by s.raw_uploaded_at
  limit p_limit;
$$;

revoke all on function sessions_to_capture(timestamptz, integer) from public;
grant execute on function sessions_to_capture(timestamptz, integer) to service_role;
