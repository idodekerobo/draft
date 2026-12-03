-- A person can edit context directly (draft context edit), and every context write adds one context_log row per document.
-- The old seven- and eight-parameter functions are dropped so a call cannot match more than one.
drop function if exists commit_context_write(uuid, uuid, jsonb, text, text, text, uuid);
drop function if exists commit_context_write(uuid, uuid, jsonb, text, text, text, uuid, uuid);

-- One row for each document a context write changes: who changed it, why, and what was removed and added.
-- Append-only, like workspace_events. commit_context_write inserts the rows with the version (see db/functions/commit_context_write.sql).
-- Versions from before this table have no rows; history falls back to context_document_history for them.
create table context_log (
  id                 uuid primary key default gen_random_uuid(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  context_version_id uuid not null,
  path               text not null,
  dimension          text generated always as (split_part(path, '/', 1)) stored,
  -- 'created' or 'edited'. The code checks the values.
  type               text not null,
  actor_kind         text not null check (actor_kind in ('person', 'agent', 'system')),
  actor_person_id    uuid,
  agent_run_id       uuid,
  reason             text not null,
  removed_text       text not null default '',
  added_text         text not null default '',
  -- True when removed_text or added_text was cut at the server's limit.
  truncated          boolean not null default false,
  words_before       integer not null,
  words_after        integer not null,
  created_at         timestamptz not null default now(),
  foreign key (context_version_id, workspace_id) references workspace_context_versions(id, workspace_id) on delete restrict,
  foreign key (agent_run_id, workspace_id) references agent_runs(id, workspace_id) on delete set null (agent_run_id),
  foreign key (actor_person_id, workspace_id) references people(id, workspace_id) on delete set null (actor_person_id)
);
create index context_log_path_idx on context_log (workspace_id, path, created_at desc);
create index context_log_dimension_idx on context_log (workspace_id, dimension, created_at desc);
create index context_log_version_idx on context_log (context_version_id);
create index context_log_search_idx on context_log using gin (to_tsvector('english', reason || ' ' || removed_text || ' ' || added_text));

alter table context_log enable row level security;

-- The team's members may read the log. Which documents a caller may see is decided in the tool (canSeeContextPath).
create policy context_log_select on context_log
  for select to authenticated
  using (
    exists (
      select 1 from workspaces w
      where w.id = context_log.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
  );

grant select on table context_log to authenticated;
grant select, insert on table context_log to service_role;

-- Writes one new context version if the workspace's current version is still
-- the one the caller read. The caller (TypeScript) has already checked each
-- changed document against the current content and computed the hash, so a
-- 'stale' answer only means another write landed first: read again and retry.
-- A synthesis run writes through here too. Its versions carry the reason 'synthesis'
-- and each adds a context_updated event tied to the run (agent_run_id), like any agent's write.
-- A person's edit (draft context edit, the context.edit tool) has no run: it passes p_actor_user_id, reason 'manual_edit',
-- and its event names that person as the actor.
-- p_changes has one element per written document (path, type, reason, removed_text, added_text, truncated, words_before,
-- words_after), built by the server. The function adds them to context_log in the same transaction, with the same actor
-- as the version's context_updated event. Seeding and memory stubs pass none, so they are not logged.
create or replace function commit_context_write(
  p_workspace_id uuid,
  p_expected_version_id uuid,
  p_documents_json jsonb,
  p_content_hash text,
  p_creation_reason text,
  p_summary text,
  p_agent_run_id uuid,
  p_actor_user_id uuid default null,
  p_changes jsonb default '[]'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current_version_id uuid;
  v_previous_number bigint;
  v_new_version_id uuid;
  v_new_version_number bigint;
  v_next_sequence bigint;
  v_now timestamptz := now();
  v_actor_kind text;
  v_actor_person uuid;
begin
  if p_creation_reason not in ('seed', 'memory_provision', 'agent_write', 'synthesis', 'manual_edit') then
    raise exception 'commit_context_write: invalid creation reason %', p_creation_reason;
  end if;

  select current_context_version_id into v_current_version_id
  from workspaces
  where id = p_workspace_id
  for update;

  if not found then
    raise exception 'commit_context_write: workspace % not found', p_workspace_id;
  end if;

  if v_current_version_id is distinct from p_expected_version_id then
    return jsonb_build_object('status', 'stale', 'current_version_id', v_current_version_id);
  end if;

  -- Under the workspace row lock, so two writers cannot pick the same number.
  select coalesce(max(version_number), 0) into v_previous_number
  from workspace_context_versions
  where workspace_id = p_workspace_id;
  v_new_version_number := v_previous_number + 1;

  insert into workspace_context_versions (
    workspace_id, version_number, previous_version_id, documents_json,
    content_hash, creation_reason, summary, agent_run_id
  ) values (
    p_workspace_id, v_new_version_number, v_current_version_id, p_documents_json,
    p_content_hash, p_creation_reason, p_summary, p_agent_run_id
  )
  returning id into v_new_version_id;

  update workspaces
  set current_context_version_id = v_new_version_id
  where id = p_workspace_id;

  -- An agent's, a synthesis run's or a person's write is news. Seeding and memory stubs stay out of the feed.
  if p_creation_reason in ('agent_write', 'synthesis', 'manual_edit') then
    select coalesce(max(sequence_number), 0) + 1 into v_next_sequence
    from workspace_events
    where workspace_id = p_workspace_id;

    -- The actor is the run, and the person the run acted for (null when it acted for no one).
    v_actor_kind := case when p_agent_run_id is null then 'person' else 'agent' end;
    v_actor_person := case when p_agent_run_id is null
      then (select pe.id from people pe where pe.workspace_id = p_workspace_id and pe.user_id = p_actor_user_id)
      else (select pe.id from agent_runs ar join people pe on pe.workspace_id = ar.workspace_id and pe.user_id = ar.on_behalf_of_user_id
            where ar.id = p_agent_run_id and ar.workspace_id = p_workspace_id)
    end;

    insert into workspace_events (
      workspace_id, sequence_number, event_type, agent_run_id, context_version_id, summary, payload_json, occurred_at,
      actor_kind, actor_person_id
    ) values (
      p_workspace_id, v_next_sequence, 'context_updated',
      p_agent_run_id,
      v_new_version_id, p_summary,
      jsonb_build_object('agent_run_id', p_agent_run_id, 'actor_user_id', p_actor_user_id), v_now,
      v_actor_kind, v_actor_person
    );

    insert into context_log (
      workspace_id, context_version_id, path, type, actor_kind, actor_person_id, agent_run_id,
      reason, removed_text, added_text, truncated, words_before, words_after, created_at
    )
    select p_workspace_id, v_new_version_id, c.path, c.type, v_actor_kind, v_actor_person, p_agent_run_id,
           c.reason, coalesce(c.removed_text, ''), coalesce(c.added_text, ''), coalesce(c.truncated, false),
           c.words_before, c.words_after, v_now
    from jsonb_to_recordset(p_changes) as c(
      path text, type text, reason text, removed_text text, added_text text, truncated boolean, words_before integer, words_after integer
    );
  end if;

  return jsonb_build_object(
    'status', 'committed',
    'new_version_id', v_new_version_id,
    'version_number', v_new_version_number
  );
end;
$$;

revoke all on function commit_context_write(uuid, uuid, jsonb, text, text, text, uuid, uuid, jsonb) from public;
grant execute on function commit_context_write(uuid, uuid, jsonb, text, text, text, uuid, uuid, jsonb) to service_role;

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

revoke all on function search_context_log(uuid, text, integer) from public;
grant execute on function search_context_log(uuid, text, integer) to service_role;
