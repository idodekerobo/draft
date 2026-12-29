-- Claims up to p_limit inbox events: pending, or claimed with an expired lease.
-- Events whose lease expired after 3 attempts are marked dead first, each with an errors row.
create or replace function claim_agent_event_inbox(
  p_limit int,
  p_lease_seconds int
)
returns setof agent_event_inbox
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
begin
  with dead as (
    update agent_event_inbox
    set status = 'dead',
        failure_code = coalesce(failure_code, 'lease_expired'),
        updated_at = now()
    where status = 'claimed'
      and lease_until < now()
      and attempts >= 3
    returning id, workspace_id, scheduled_task_id, attempts, failure_code
  )
  insert into errors (workspace_id, scheduled_task_id, operation, message, detail_json)
  select workspace_id, scheduled_task_id, 'scheduling',
         'An inbox event''s lease expired after ' || attempts || ' attempts, so it will not run',
         jsonb_build_object('code', 'agent_event_dead', 'event_id', id, 'failure_code', failure_code)
  from dead;

  select array_agg(id) into v_ids
  from (
    select id
    from agent_event_inbox
    where status = 'pending'
       or (status = 'claimed' and lease_until < now())
    order by created_at asc
    limit p_limit
    for update skip locked
  ) eligible;

  if v_ids is null then
    return;
  end if;

  return query
    update agent_event_inbox
    set status = 'claimed',
        lease_until = now() + make_interval(secs => p_lease_seconds),
        attempts = attempts + 1,
        updated_at = now()
    where id = any(v_ids)
    returning *;
end;
$$;

revoke all on function claim_agent_event_inbox(int, int) from public, anon, authenticated;
grant execute on function claim_agent_event_inbox(int, int) to service_role;
