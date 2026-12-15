-- Serialize creation for one owner so concurrent requests cannot exceed the document cap.
create function enforce_personal_memory_document_limit() returns trigger
language plpgsql set search_path = public as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.workspace_id::text || ':' || new.user_id::text, 0));
  if not exists (select 1 from personal_memory_documents where workspace_id = new.workspace_id and user_id = new.user_id and path = new.path)
     and (select count(*) from personal_memory_documents where workspace_id = new.workspace_id and user_id = new.user_id) >= 150 then
    raise exception using errcode = '23514', message = 'personal_memory_document_limit';
  end if;
  return new;
end;
$$;

create trigger personal_memory_document_limit before insert on personal_memory_documents
for each row execute function enforce_personal_memory_document_limit();
