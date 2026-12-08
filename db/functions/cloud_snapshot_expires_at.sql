-- When a session's snapshot expires. No expiresAt means the provider keeps it; a malformed value counts as expired,
-- so one bad row cannot stop a sweep.
create or replace function cloud_snapshot_expires_at(p_snapshot jsonb)
returns timestamptz
language plpgsql
stable
set search_path = public
as $$
begin
  if p_snapshot is null then return null; end if;
  if p_snapshot->>'expiresAt' is null then return 'infinity'; end if;
  return (p_snapshot->>'expiresAt')::timestamptz;
exception when others then
  return '-infinity';
end;
$$;

revoke all on function cloud_snapshot_expires_at(jsonb) from public, anon, authenticated;
