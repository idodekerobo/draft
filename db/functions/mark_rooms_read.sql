-- Saves how far a person has read, for many rooms and threads at once.
-- p_reads: [{ "roomId", "seq" }] for a room, or [{ "roomId", "threadRootId", "seq" }] for a thread.
-- A position never moves back or past the end of the room, and a room the person may not read is skipped.
create or replace function mark_rooms_read(p_workspace_id uuid, p_user_id uuid, p_reads jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_read record;
  v_seq bigint;
begin
  for v_read in
    select r.id as room_id, r.last_seq, x."threadRootId" as root_id, x.seq
    from jsonb_to_recordset(p_reads) as x("roomId" uuid, "threadRootId" uuid, seq bigint)
    join public.rooms r on r.id = x."roomId" and r.workspace_id = p_workspace_id
    where exists (select 1 from public.room_reader_ids(r.id) u where u = p_user_id)
      and (x."threadRootId" is null or exists (
        select 1 from public.room_messages m where m.id = x."threadRootId" and m.room_id = r.id and m.thread_root_id is null))
    order by r.id
  loop
    v_seq := least(greatest(v_read.seq, 0), v_read.last_seq);
    insert into public.room_members as m (room_id, workspace_id, user_id, seen_through_seq, threads_seen)
    values (
      v_read.room_id, p_workspace_id, p_user_id,
      case when v_read.root_id is null then v_seq else 0 end,
      case when v_read.root_id is null then '{}'::jsonb else jsonb_build_object(v_read.root_id::text, v_seq) end
    )
    on conflict (room_id, user_id) do update set
      seen_through_seq = greatest(m.seen_through_seq, excluded.seen_through_seq),
      threads_seen = case when v_read.root_id is null then m.threads_seen
        else m.threads_seen || jsonb_build_object(v_read.root_id::text, greatest(coalesce((m.threads_seen->>v_read.root_id::text)::bigint, 0), v_seq)) end,
      updated_at = now();
  end loop;
  perform public.broadcast_signal('signals:user:' || p_user_id, 'room.read', jsonb_build_object('reads', p_reads));
end;
$$;

revoke all on function mark_rooms_read(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function mark_rooms_read(uuid, uuid, jsonb) to service_role;
