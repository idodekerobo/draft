-- A message names its files in payload.attachment_ids, in the order they were added. When the
-- input row is inserted, this links those files to it in the same transaction, so a message
-- never exists without them. A bad id makes the insert fail, and the caller sees the error text.
-- The limit of 5 is MAX_ATTACHMENTS_PER_MESSAGE in core/src/live-sessions.ts. It lives on the
-- insert, not in create_session_input, so it holds whichever way an input is created.
create or replace function link_session_input_attachments()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_found int;
  v_ready int;
begin
  if jsonb_typeof(new.payload->'attachment_ids') is distinct from 'array' then
    raise exception 'attachment_not_found';
  end if;

  select coalesce(array_agg(t.id::uuid order by t.ord), '{}') into v_ids
  from jsonb_array_elements_text(new.payload->'attachment_ids') with ordinality as t(id, ord);

  if cardinality(v_ids) > 5 then
    raise exception 'too_many_attachments';
  end if;
  if cardinality(v_ids) = 0
     or cardinality(array(select distinct unnest(v_ids))) <> cardinality(v_ids) then
    raise exception 'attachment_not_found';
  end if;

  -- Lock the files so two messages cannot claim the same one.
  select count(*), count(*) filter (where status = 'ready') into v_found, v_ready
  from (
    select status from session_attachments
    where id = any(v_ids)
      and session_id = new.session_id
      and workspace_id = new.workspace_id
      and uploader_user_id = new.author_user_id
      and input_id is null
    for update
  ) claimed;
  if v_found <> cardinality(v_ids) then
    raise exception 'attachment_not_found';
  end if;
  if v_ready <> v_found then
    raise exception 'attachment_not_ready';
  end if;

  update session_attachments set input_id = new.id where id = any(v_ids);
  return new;
end;
$$;

revoke all on function link_session_input_attachments() from public, anon, authenticated;
