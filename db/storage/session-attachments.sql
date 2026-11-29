-- Private. Holds the files people add to messages in a session. The backend hands out
-- signed upload and download URLs, so there is no authenticated read or write path.
--
-- Object key convention:
--   <workspace_id>/<session_id>/<attachment_id>/<sanitized name>
--
-- The bucket caps each file at 30 MB (31457280 bytes), the same number as
-- MAX_ATTACHMENT_BYTES in core/src/live-sessions.ts.
insert into storage.buckets (id, name, public, file_size_limit)
values ('session-attachments', 'session-attachments', false, 31457280)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit;
