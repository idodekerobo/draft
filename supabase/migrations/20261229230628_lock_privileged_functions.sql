-- A security definer function runs as its owner and skips row-level security. Only the backend (service_role) may call
-- one. Revoking from public alone was not enough: Supabase also grants execute to anon and authenticated by name.
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

-- Row-level security policies call these as the signed-in user.
grant execute on function current_user_org_id(), current_user_team_id(), current_user_person_id(uuid) to authenticated;

-- A new function starts closed. Postgres grants public execute globally and Supabase grants anon and authenticated in
-- the schema, so each needs its own statement. A function a policy calls now needs an explicit grant to authenticated.
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;
