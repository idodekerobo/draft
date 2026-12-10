-- The Home "Get started" checklist keeps its progress on the user, so web and desktop agree.
-- Keys: routine_at, source_at, knowledge_at, completed_at, dismissed_at (ISO times). Only the backend writes them.
alter table public.users add column get_started jsonb not null default '{}'::jsonb;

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
