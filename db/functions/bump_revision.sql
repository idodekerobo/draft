-- Trigger function: raises revision by one on every update. An app applies a pushed change only when its
-- revision is newer than the one it holds, so a late or repeated message cannot undo a newer state.
create or replace function bump_revision()
returns trigger
language plpgsql
as $$
begin
  new.revision := old.revision + 1;
  return new;
end;
$$;
