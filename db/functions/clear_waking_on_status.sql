-- waking is true only while a wake is starting. The sessions_clear_waking trigger (db/schemas/sessions.sql) runs it.
create or replace function clear_waking_on_status()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status <> 'starting' then
    new.waking := false;
  end if;
  return new;
end;
$$;
