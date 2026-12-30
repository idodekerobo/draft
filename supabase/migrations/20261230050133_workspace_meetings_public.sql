-- When true, Fireflies and Granola meetings are saved as shared, so everyone in the workspace can read them.
alter table public.workspaces add column meetings_public boolean not null default false;
