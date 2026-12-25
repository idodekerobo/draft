-- Private. Holds the files people and agents add to messages in a room. The backend hands out
-- signed upload and download URLs, so there is no authenticated read or write path.
--
-- Object key convention:
--   <workspace_id>/<room_id>/<file_id>/<sanitized name>
--
-- The bucket caps each file at 50 MB (52428800 bytes), the same number as
-- MAX_ROOM_FILE_BYTES in core/src/rooms.ts.
insert into storage.buckets (id, name, public, file_size_limit)
values ('room-files', 'room-files', false, 52428800)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit;
