-- Source search rebuilt the search data of every source on each call (to match and to rank), and timed out.
-- Store it once per row. Adding the column rewrites the table and blocks reads and writes while it runs.
alter table source_items
  add column search_vector tsvector
  generated always as (to_tsvector('english', coalesce(content_markdown, ''))) stored;

create index source_items_search_vector_gin_idx on source_items using gin (search_vector);

create or replace function search_sources(
  p_workspace_id uuid,
  p_caller_user_id uuid,
  p_query text default null,
  p_provider text default null,
  p_types text[] default null,
  p_since timestamptz default null,
  p_until timestamptz default null,
  p_after_rank real default null,
  p_after_occurred_at timestamptz default null,
  p_after_id uuid default null,
  p_limit int default 11,
  p_person_terms text[] default null
)
returns table (
  source_item_id uuid,
  source_version text,
  title text,
  provider text,
  item_type text,
  representation_kind text,
  occurred_at timestamptz,
  source_time_start timestamptz,
  source_time_end timestamptz,
  metadata_json jsonb,
  content_markdown text,
  sanitized_raw_json jsonb,
  captured_session_id uuid,
  excerpt text,
  rank real
)
language sql
security definer
set search_path = public
stable
as $$
  -- ts_headline is comparatively expensive (it re-scans and highlights the
  -- full document), so it's computed only for the page actually returned,
  -- after ranking/keyset-filtering/limiting have already cut the candidate
  -- set down -- ts_rank_cd still has to run over every matching row, since
  -- correct ordering depends on it.
  with ranked as (
    select
      si.id,
      si.external_version,
      coalesce(si.metadata_json->>'title', si.metadata_json->>'project') as title,
      sc.provider,
      si.item_type,
      si.representation_kind,
      si.occurred_at,
      si.source_time_start,
      si.source_time_end,
      si.metadata_json,
      si.content_markdown,
      si.sanitized_raw_json,
      si.captured_session_id,
      (case when p_query is null then 0 else ts_rank_cd(
        si.search_vector,
        websearch_to_tsquery('english', p_query)
      ) end)::real as rank
    from source_items si
    join connections sc
      on sc.id = si.connection_id
     and sc.workspace_id = si.workspace_id
    where si.workspace_id = p_workspace_id
      and si.lifecycle_status = 'active'
      and (si.visibility = 'shared' or si.owner_user_id = p_caller_user_id)
      and (p_provider is null or sc.provider = p_provider)
      and (p_types is null or si.item_type = any(p_types))
      and (p_since is null or coalesce(si.source_time_end, si.source_time_start, si.occurred_at) >= p_since)
      and (p_until is null or coalesce(si.source_time_start, si.source_time_end, si.occurred_at) < p_until)
      and (p_query is null or si.search_vector @@ websearch_to_tsquery('english', p_query))
      -- A person's identity ids (email, Slack, Linear...) as whole words in the text or the metadata.
      and (p_person_terms is null or exists (
        select 1
        from unnest(p_person_terms) as term
        where coalesce(si.content_markdown, '') || ' ' || si.metadata_json::text
          ~* ('\m' || regexp_replace(term, '([\\.^$|()\[\]{}*+?])', '\\\1', 'g') || '\M')
      ))
  ),
  paged as (
    select r.*
    from ranked r
    where p_after_rank is null
       or r.rank < p_after_rank
       or (r.rank = p_after_rank and r.occurred_at < p_after_occurred_at)
       or (r.rank = p_after_rank and r.occurred_at = p_after_occurred_at and r.id > p_after_id)
    order by r.rank desc, r.occurred_at desc, r.id asc
    limit greatest(1, least(p_limit, 101))
  )
  select
    p.id,
    p.external_version,
    p.title,
    p.provider,
    p.item_type,
    p.representation_kind,
    p.occurred_at,
    p.source_time_start,
    p.source_time_end,
    p.metadata_json,
    p.content_markdown,
    p.sanitized_raw_json,
    p.captured_session_id,
    (case when p_query is null then left(coalesce(p.content_markdown, ''), 400) else ts_headline(
      'english', coalesce(p.content_markdown, ''), websearch_to_tsquery('english', p_query),
      'MaxFragments=2, MaxWords=35, MinWords=15, StartSel=**, StopSel=**'
    ) end) as excerpt,
    p.rank
  from paged p
  order by p.rank desc, p.occurred_at desc, p.id asc;
$$;
