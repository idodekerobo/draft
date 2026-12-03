-- The failed-run notice is named for what it says: run_failed. It is sent only when a run of the context update fails.
-- A workspace event of type run_result is a different record and keeps its name.
alter table notifications drop constraint notifications_type_check;
update notifications set type = 'run_failed' where type = 'run_result';
alter table notifications add constraint notifications_type_check
  check (type in ('message', 'todo_routed', 'run_failed', 'connection_attention', 'identity_proposed', 'todo_reassign', 'question'));
