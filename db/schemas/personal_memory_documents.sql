-- One person's memory in one workspace. Only that person can read it; all writes go through the backend.
create table personal_memory_documents (
  id                uuid primary key default gen_random_uuid(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  user_id           uuid not null references users(id) on delete cascade,
  path              text not null check (path ~ '^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}\.md$' and path not like 'memory/%' and path not like '%..%'),
  content           text not null check (octet_length(content) <= 20000),
  description       text not null,
  type              text,
  pinned            boolean not null default false,
  content_hash      text not null,
  last_edited_by    text not null check (last_edited_by in ('person', 'agent')),
  last_agent_run_id uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (workspace_id, user_id, path),
  foreign key (last_agent_run_id, workspace_id) references agent_runs(id, workspace_id) on delete set null (last_agent_run_id)
);
create index personal_memory_documents_owner_idx on personal_memory_documents (workspace_id, user_id);

alter table personal_memory_documents enable row level security;

-- Only the owner, and only while they are a member of the workspace. No write policies: writes use the service role.
create policy personal_memory_documents_select on personal_memory_documents
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from workspaces w
      where w.id = personal_memory_documents.workspace_id
        and w.organization_id = current_user_org_id()
        and w.team_id = current_user_team_id()
        and w.access_mode = 'team_default'
    )
  );

grant select on table personal_memory_documents to authenticated;
grant select, insert, update, delete on table personal_memory_documents to service_role;

create trigger personal_memory_document_limit before insert on personal_memory_documents
for each row execute function enforce_personal_memory_document_limit();
