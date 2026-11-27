-- Which Draft run made a tool call, and whether the caller is proven to be a Draft session or an outside agent.
alter table agent_query_log
  add column agent_run_id uuid references agent_runs(id) on delete set null,
  add column origin text check (origin in ('external', 'draft_verified')),  -- null = rows from before this column
  add column host_id text;

create index agent_query_log_run_idx on agent_query_log (agent_run_id) where agent_run_id is not null;

alter table agent_run_tool_calls
  add column acting_user_id uuid references users(id) on delete set null,   -- the owner, when the run acts with a person's authority
  add column surface text check (surface in ('mcp', 'cli', 'app'));         -- null = rows from before this column
