-- Context log rows whose reason, removed text or added text match p_query (web search syntax), newest first.
create or replace function search_context_log(p_workspace_id uuid, p_query text, p_limit integer default 20)
returns setof context_log
language sql
stable
security definer
set search_path = public
as $$
  select * from context_log
  where workspace_id = p_workspace_id
    and to_tsvector('english', reason || ' ' || removed_text || ' ' || added_text) @@ websearch_to_tsquery('english', p_query)
  order by created_at desc
  limit greatest(least(p_limit, 50), 1);
$$;

revoke all on function search_context_log(uuid, text, integer) from public, anon, authenticated;
grant execute on function search_context_log(uuid, text, integer) to service_role;
