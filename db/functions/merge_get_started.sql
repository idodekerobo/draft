-- Adds keys that are not set yet. A key that is already set wins, so a step never un-completes
-- and two parallel Home loads cannot overwrite each other or a dismiss.
create or replace function public.merge_get_started(p_user_id uuid, p_patch jsonb)
returns jsonb
language sql
security definer
set search_path = public
as $$
  update public.users
  set get_started = p_patch || get_started
  where id = p_user_id
  returning get_started;
$$;

revoke all on function public.merge_get_started(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.merge_get_started(uuid, jsonb) to service_role;
