-- Inbox assignment rules + SLA: auto-assign (round robin, owner preference, leave),
-- waiting_since lifecycle, locked fields, SLA sweep, stats, isolation.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a5000000-0000-0000-0000-000000000001', 'owner@inbox.test'),
  ('a5000000-0000-0000-0000-000000000002', 'sales1@inbox.test'),
  ('a5000000-0000-0000-0000-000000000003', 'sales2@inbox.test'),
  ('a5000000-0000-0000-0000-000000000004', 'staff@inbox.test'),
  ('a5000000-0000-0000-0000-000000000005', 'other@inbox.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 'Inbox Co');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('c5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000002', 'sales'),
  ('c5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000003', 'sales'),
  ('c5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000004', 'staff');
insert into public.social_channels (id, business_id, platform, external_id, name) values
  ('d5000000-0000-0000-0000-000000000001', 'c5000000-0000-0000-0000-000000000001', 'whatsapp', '555000111', 'Main line');
insert into public.customers (id, business_id, code, name, owner_user_id) values
  ('f5000000-0000-0000-0000-000000000001', 'c5000000-0000-0000-0000-000000000001', 'C-IB1', 'Known Mona', 'a5000000-0000-0000-0000-000000000003');

-- Owner sets the default rule.
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$ begin
  begin
    insert into public.social_assignment_rules (business_id, member_ids) values
      ('c5000000-0000-0000-0000-000000000001', array['a5000000-0000-0000-0000-000000000004']::uuid[]);
    raise exception 'staff accepted as chat agent';
  exception when raise_exception then
    if sqlerrm not like 'Only owners%' then raise; end if;
  end;
  begin
    insert into public.social_assignment_rules (business_id, member_ids) values ('c5000000-0000-0000-0000-000000000001', '{}');
    raise exception 'empty rule accepted';
  exception when raise_exception then
    if sqlerrm not like 'Pick at least%' then raise; end if;
  end;
  insert into public.social_assignment_rules (business_id, strategy, member_ids, sla_minutes) values
    ('c5000000-0000-0000-0000-000000000001', 'round_robin',
     array['a5000000-0000-0000-0000-000000000002', 'a5000000-0000-0000-0000-000000000003']::uuid[], 10);
end $$;
reset role;

-- Webhook (no user) creates chats: round robin 2 → 3 → 2; a known customer goes to their owner.
insert into public.social_conversations (id, business_id, channel_id, platform, external_user_id, display_name) values
  ('e5000000-0000-0000-0000-000000000001', 'c5000000-0000-0000-0000-000000000001', 'd5000000-0000-0000-0000-000000000001', 'whatsapp', '2010001', 'A'),
  ('e5000000-0000-0000-0000-000000000002', 'c5000000-0000-0000-0000-000000000001', 'd5000000-0000-0000-0000-000000000001', 'whatsapp', '2010002', 'B');
insert into public.social_conversations (id, business_id, channel_id, platform, external_user_id, display_name, customer_id) values
  ('e5000000-0000-0000-0000-000000000003', 'c5000000-0000-0000-0000-000000000001', 'd5000000-0000-0000-0000-000000000001', 'whatsapp', '2010003', 'Mona', 'f5000000-0000-0000-0000-000000000001');
-- sales2 goes on leave today → the next chat skips them.
insert into public.leave_requests (business_id, user_id, start_date, end_date, status) values
  ('c5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000003', public.business_today(), public.business_today(), 'approved');
insert into public.social_conversations (id, business_id, channel_id, platform, external_user_id, display_name) values
  ('e5000000-0000-0000-0000-000000000004', 'c5000000-0000-0000-0000-000000000001', 'd5000000-0000-0000-0000-000000000001', 'whatsapp', '2010004', 'D');
do $$ begin
  if (select assigned_user_id from public.social_conversations where id = 'e5000000-0000-0000-0000-000000000001') <> 'a5000000-0000-0000-0000-000000000002'
     or (select assigned_user_id from public.social_conversations where id = 'e5000000-0000-0000-0000-000000000002') <> 'a5000000-0000-0000-0000-000000000003' then
    raise exception 'round robin wrong';
  end if;
  if (select assigned_user_id from public.social_conversations where id = 'e5000000-0000-0000-0000-000000000003') <> 'a5000000-0000-0000-0000-000000000003' then
    raise exception 'customer owner not preferred';
  end if;
  if (select assigned_user_id from public.social_conversations where id = 'e5000000-0000-0000-0000-000000000004') <> 'a5000000-0000-0000-0000-000000000002' then
    raise exception 'person on leave got a chat';
  end if;
end $$;

-- Waiting: inbound sets it, a sent reply clears it, a failed one doesn't.
insert into public.social_messages (business_id, conversation_id, direction, author, body, external_id, created_at) values
  ('c5000000-0000-0000-0000-000000000001', 'e5000000-0000-0000-0000-000000000001', 'in', 'customer', 'Hi', 'w.1', now() - interval '30 minutes'),
  ('c5000000-0000-0000-0000-000000000001', 'e5000000-0000-0000-0000-000000000001', 'in', 'customer', 'Hello?', 'w.2', now() - interval '20 minutes'),
  ('c5000000-0000-0000-0000-000000000001', 'e5000000-0000-0000-0000-000000000002', 'in', 'customer', 'Price?', 'w.3', now() - interval '2 minutes');
do $$ begin
  if (select waiting_since from public.social_conversations where id = 'e5000000-0000-0000-0000-000000000001') > now() - interval '29 minutes' then
    raise exception 'waiting_since should be the first unanswered message';
  end if;
end $$;

set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ declare j jsonb; begin
  begin
    update public.social_conversations set waiting_since = null where id = 'e5000000-0000-0000-0000-000000000001';
    raise exception 'agent cleared waiting_since by hand';
  exception when raise_exception then
    if sqlerrm not like '%managed by Raqimo%' then raise; end if;
  end;
  begin
    update public.social_conversations set assigned_user_id = 'a5000000-0000-0000-0000-000000000004' where id = 'e5000000-0000-0000-0000-000000000001';
    raise exception 'chat assigned to staff';
  exception when raise_exception then
    if sqlerrm not like 'Assign the chat%' then raise; end if;
  end;
  j := public.social_inbox_stats('c5000000-0000-0000-0000-000000000001');
  if (j->>'waiting')::int <> 2 or (j->>'breached')::int <> 1 or (j->>'open')::int <> 4 then raise exception 'stats wrong: %', j; end if;
  insert into public.social_messages (business_id, conversation_id, direction, author, author_user_id, body, status) values
    ('c5000000-0000-0000-0000-000000000001', 'e5000000-0000-0000-0000-000000000002', 'out', 'agent', auth.uid(), 'Will fail', 'failed');
  -- reassigning a chat to a colleague notifies them
  update public.social_conversations set assigned_user_id = 'a5000000-0000-0000-0000-000000000001' where id = 'e5000000-0000-0000-0000-000000000004';
end $$;
reset role;
set local "request.jwt.claim.sub" = '';  -- the sweep runs as the service role (no user)
do $$ begin
  if (select waiting_since from public.social_conversations where id = 'e5000000-0000-0000-0000-000000000002') is null then
    raise exception 'a failed reply cleared waiting';
  end if;
  if not exists (select 1 from public.notifications where user_id = 'a5000000-0000-0000-0000-000000000001' and type = 'conversation_assigned') then
    raise exception 'reassignment not notified';
  end if;
  -- SLA sweep: A (30 min) breached → its assignee; once only.
  if public.social_sla_sweep() <> 1 then raise exception 'sweep should alert once'; end if;
  if public.social_sla_sweep() <> 0 then raise exception 'sweep alerted twice'; end if;
  if not exists (select 1 from public.notifications where user_id = 'a5000000-0000-0000-0000-000000000002' and type = 'inbox_sla_breached') then
    raise exception 'assignee not alerted';
  end if;
end $$;

set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.social_messages (business_id, conversation_id, direction, author, author_user_id, body, status) values
  ('c5000000-0000-0000-0000-000000000001', 'e5000000-0000-0000-0000-000000000001', 'out', 'agent', auth.uid(), 'Sorry for the wait', 'sent');
reset role;
do $$ begin
  if exists (select 1 from public.social_conversations where id = 'e5000000-0000-0000-0000-000000000001'
              and (waiting_since is not null or sla_alerted_at is not null or last_outbound_at is null)) then
    raise exception 'sent reply did not clear waiting';
  end if;
end $$;

-- Staff and outsiders see no rules and no stats.
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000004';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.social_assignment_rules) then raise exception 'staff sees rules'; end if;
  if (public.social_inbox_stats('c5000000-0000-0000-0000-000000000001')->>'open')::int <> 0 then raise exception 'staff sees inbox stats'; end if;
end $$;
set local "request.jwt.claim.sub" = 'a5000000-0000-0000-0000-000000000005';
do $$ begin
  if exists (select 1 from public.social_assignment_rules) then raise exception 'outsider sees rules'; end if;
  begin
    insert into public.social_assignment_rules (business_id, member_ids) values
      ('c5000000-0000-0000-0000-000000000001', array['a5000000-0000-0000-0000-000000000005']::uuid[]);
    raise exception 'outsider wrote a rule';
  exception when insufficient_privilege then null;
           when raise_exception then if sqlerrm like 'outsider%' then raise; end if;
  end;
end $$;
rollback;
