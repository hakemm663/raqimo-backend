-- 24/7 notifications: the database writes targeted notifications for OS events.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('60000000-0000-0000-0000-000000000001', 'owner@nt.test'),
  ('60000000-0000-0000-0000-000000000002', 'sales@nt.test'),
  ('60000000-0000-0000-0000-000000000003', 'courier@nt.test'),
  ('60000000-0000-0000-0000-000000000004', 'staff@nt.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = '60000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('b6000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000001', 'Notify Co');
insert into public.products (id, business_id, name, unit_price, track_stock, stock_qty, low_stock_threshold)
  values ('e6000000-0000-0000-0000-000000000001', 'b6000000-0000-0000-0000-000000000001', 'Vitamin C', 90, true, 6, 5);
reset role;
insert into public.business_members (business_id, user_id, role, display_name) values
  ('b6000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000002', 'sales', 'Sara'),
  ('b6000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000003', 'courier', 'Karim'),
  ('b6000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000004', 'staff', 'Nour');

-- Sales sells 2 units (stock 6 → 4 crosses the reorder point) and wins a deal.
set local "request.jwt.claim.sub" = '60000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.orders (id, business_id, channel, status) values ('a6000000-0000-0000-0000-000000000001', 'b6000000-0000-0000-0000-000000000001', 'whatsapp', 'draft');
insert into public.order_items (order_id, business_id, product_id, description, quantity, unit_price)
  values ('a6000000-0000-0000-0000-000000000001', 'b6000000-0000-0000-0000-000000000001', 'e6000000-0000-0000-0000-000000000001', 'Vitamin C', 2, 90);
update public.orders set status = 'confirmed' where id = 'a6000000-0000-0000-0000-000000000001';
insert into public.deals (business_id, title, value, stage) values ('b6000000-0000-0000-0000-000000000001', 'Clinic contract', 30000, 'won');
-- Staff dispatches to the courier; the courier fails it.
reset role;
set local "request.jwt.claim.sub" = '60000000-0000-0000-0000-000000000004';
set local role authenticated;
insert into public.deliveries (id, business_id, order_id, courier_user_id, status, address, recipient_name)
  values ('f6000000-0000-0000-0000-000000000001', 'b6000000-0000-0000-0000-000000000001', 'a6000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000003', 'assigned', 'Maadi', 'Hana');
reset role;
set local "request.jwt.claim.sub" = '60000000-0000-0000-0000-000000000003';
set local role authenticated;
update public.deliveries set status = 'failed', failure_reason = 'No answer' where id = 'f6000000-0000-0000-0000-000000000001';
insert into public.leave_requests (business_id, start_date, end_date, kind) values ('b6000000-0000-0000-0000-000000000001', current_date + 1, current_date + 2, 'sick');
-- The courier assigns themselves a task → nobody is notified about their own action.
insert into public.tasks (business_id, title, assignee_user_id) values ('b6000000-0000-0000-0000-000000000001', 'Fuel the bike', '60000000-0000-0000-0000-000000000003');
reset role;
-- Owner assigns a task to staff and approves the leave.
set local "request.jwt.claim.sub" = '60000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.tasks (business_id, title, assignee_user_id, due_date) values ('b6000000-0000-0000-0000-000000000001', 'Count shelf B', '60000000-0000-0000-0000-000000000004', current_date);
update public.leave_requests set status = 'approved' where business_id = 'b6000000-0000-0000-0000-000000000001';
reset role;

do $$ declare got text; begin
  select string_agg(u || ':' || t, ',' order by u, t) into got from (
    select right(user_id::text, 1) u, type t from public.notifications where business_id = 'b6000000-0000-0000-0000-000000000001') x;
  if got is distinct from '1:deal_won,1:delivery_failed,1:leave_requested,1:order_new,1:stock_low,3:delivery_assigned,3:leave_approved,4:task_assigned' then
    raise exception 'FAIL notifications %', got;
  end if;
  if exists (select 1 from public.notifications where business_id = 'b6000000-0000-0000-0000-000000000001'
             and (data->>'route' is null or pushed_at is not null)) then
    raise exception 'FAIL every row needs a route and starts unpushed';
  end if;
  raise notice 'PASS 1 targeted notifications';
end $$;

-- TEST 2: members can't call the internal helpers; the push queue is claimed once.
set local "request.jwt.claim.sub" = '60000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  perform public.os_notify('60000000-0000-0000-0000-000000000001', 'b6000000-0000-0000-0000-000000000001', 'x', 'spoof', 'spoof', 'spoof', 'spoof', '{}');
  raise exception 'FAIL member called os_notify';
exception when insufficient_privilege then raise notice 'PASS 2 helpers are internal';
end $$;
reset role;
do $$ declare a int; b int; begin
  select count(*) into a from public.claim_pending_pushes(500);
  select count(*) into b from public.claim_pending_pushes(500);
  if a < 8 or b <> 0 then raise exception 'FAIL claim % then %', a, b; end if;
  raise notice 'PASS 3 push queue claimed once';
end $$;

-- TEST 4: daily digest tells the staff member about today's task.
do $$ declare r jsonb; begin
  r := public.os_daily_digest();
  if (r->>'tasks')::int < 1 or not exists (select 1 from public.notifications where user_id = '60000000-0000-0000-0000-000000000004' and type = 'tasks_due') then
    raise exception 'FAIL digest %', r;
  end if;
  raise notice 'PASS 4 daily digest';
end $$;
rollback;
