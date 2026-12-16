-- Business OS spine: roles, RLS, same-business guards, automation.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('30000000-0000-0000-0000-000000000001', 'owner@os.test'),
  ('30000000-0000-0000-0000-000000000002', 'sales@os.test'),
  ('30000000-0000-0000-0000-000000000003', 'courier@os.test'),
  ('30000000-0000-0000-0000-000000000004', 'staff@os.test'),
  ('30000000-0000-0000-0000-000000000005', 'viewer@os.test'),
  ('30000000-0000-0000-0000-000000000009', 'other@os.test')
on conflict do nothing;

begin;
-- Owner creates the business (auto-enrolled as owner) and products/contacts.
set local "request.jwt.claim.sub" = '30000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('b0000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001', 'Nile Studio');
insert into public.customers (id, business_id, code, name, lifecycle_stage, source)
  values ('c0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'CUST-OS-1', 'Mona Lead', 'lead', 'instagram');
insert into public.products (id, business_id, name, unit_price) values ('e0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'T-shirt', 250);
reset role;

-- Team: owner invites employees (backend does this with the service role after role checks).
insert into public.business_members (business_id, user_id, role) values
  ('b0000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000002', 'sales'),
  ('b0000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000003', 'courier'),
  ('b0000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000004', 'staff'),
  ('b0000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000005', 'viewer');
-- A different business, for cross-business checks.
insert into public.businesses (id, owner_id, name) values ('b0000000-0000-0000-0000-000000000009', '30000000-0000-0000-0000-000000000009', 'Rival');
insert into public.customers (id, business_id, code, name) values ('c0000000-0000-0000-0000-000000000009', 'b0000000-0000-0000-0000-000000000009', 'CUST-R-1', 'Rival Client');

-- TEST 1: sales converts a lead into a deal, wins it → event logged, probability 100.
set local "request.jwt.claim.sub" = '30000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.deals (id, business_id, customer_id, title, value, stage)
  values ('d1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001', 'Brand shoot', 12000, 'proposal');
update public.deals set stage = 'won' where id = 'd1000000-0000-0000-0000-000000000001';
update public.customers set lifecycle_stage = 'customer' where id = 'c0000000-0000-0000-0000-000000000001';
do $$ declare r record; n int; begin
  select * into r from public.deals where id = 'd1000000-0000-0000-0000-000000000001';
  if r.probability <> 100 or r.won_at is null then raise exception 'FAIL won bookkeeping %', r; end if;
  select count(*) into n from public.business_events where entity_id = 'd1000000-0000-0000-0000-000000000001' and kind = 'stage_changed';
  if n <> 1 then raise exception 'FAIL deal event count %', n; end if;
  raise notice 'PASS 1 sales wins a deal, event logged';
end $$;

-- TEST 2: a deal can't point at another business's customer.
do $$ begin
  insert into public.deals (business_id, customer_id, title) values ('b0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000009', 'Stolen');
  raise exception 'FAIL cross-business deal accepted';
exception when sqlstate 'P0001' then
  if sqlerrm like 'FAIL%' then raise; end if;
  raise notice 'PASS 2 cross-business reference rejected';
end $$;

-- TEST 3: sales creates an order with items → number + total computed; stock moves.
insert into public.orders (id, business_id, customer_id, deal_id, channel)
  values ('a1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000001', 'social');
insert into public.order_items (order_id, business_id, product_id, description, quantity, unit_price)
  values ('a1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 'T-shirt', 3, 250);
do $$ declare r record; begin
  select * into r from public.orders where id = 'a1000000-0000-0000-0000-000000000001';
  if r.total <> 750 or r.order_number !~ '^ORD-\d{4}-0001$' then raise exception 'FAIL order % %', r.total, r.order_number; end if;
  raise notice 'PASS 3 order number + total';
end $$;
reset role;
set local "request.jwt.claim.sub" = '30000000-0000-0000-0000-000000000004';
set local role authenticated;
insert into public.stock_movements (business_id, product_id, qty_change, reason) values ('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 20, 'purchase');
insert into public.stock_movements (business_id, product_id, qty_change, reason, order_id) values ('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', -3, 'sale', 'a1000000-0000-0000-0000-000000000001');
-- staff dispatches a delivery to the courier
insert into public.deliveries (id, business_id, order_id, customer_id, courier_user_id, status, address)
  values ('f1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000003', 'assigned', 'Zamalek, Cairo');
insert into public.deliveries (business_id, status, address) values ('b0000000-0000-0000-0000-000000000001', 'pending', 'Not for the courier');
reset role;
do $$ declare q numeric; begin
  select stock_qty into q from public.products where id = 'e0000000-0000-0000-0000-000000000001';
  if q <> 17 then raise exception 'FAIL stock %', q; end if;
  raise notice 'PASS 4 stock movements update quantity';
end $$;

-- TEST 5: courier sees only their delivery and can post GPS + mark delivered.
set local "request.jwt.claim.sub" = '30000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ declare n int; begin
  select count(*) into n from public.deliveries;
  if n <> 1 then raise exception 'FAIL courier sees % deliveries', n; end if;
  select count(*) into n from public.deals;
  if n <> 0 then raise exception 'FAIL courier sees deals'; end if;
  update public.deliveries set status = 'in_transit', last_lat = 30.06, last_lng = 31.22, last_seen_at = now() where id = 'f1000000-0000-0000-0000-000000000001';
  update public.deliveries set status = 'delivered', delivered_at = now() where id = 'f1000000-0000-0000-0000-000000000001';
  raise notice 'PASS 5 courier scope + updates';
end $$;
-- courier clocks in (own row only)
insert into public.attendance (business_id, lat, lng, within_geofence) values ('b0000000-0000-0000-0000-000000000001', 30.05, 31.23, true);
do $$ begin
  insert into public.attendance (business_id, user_id) values ('b0000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000004');
  raise exception 'FAIL clocked in for someone else';
exception when insufficient_privilege then raise notice 'PASS 6 attendance is own-only';
end $$;
insert into public.leave_requests (business_id, start_date, end_date, reason) values ('b0000000-0000-0000-0000-000000000001', current_date + 7, current_date + 8, 'Family');
reset role;

-- TEST 7: viewer can read deals but not write; can't approve leave.
set local "request.jwt.claim.sub" = '30000000-0000-0000-0000-000000000005';
set local role authenticated;
do $$ declare n int; begin
  select count(*) into n from public.deals; if n <> 1 then raise exception 'FAIL viewer read %', n; end if;
  begin
    insert into public.deals (business_id, title) values ('b0000000-0000-0000-0000-000000000001', 'Nope');
    raise exception 'FAIL viewer wrote a deal';
  exception when insufficient_privilege then null; end;
  update public.leave_requests set status = 'approved';
  if exists (select 1 from public.leave_requests where status = 'approved') then raise exception 'FAIL viewer approved leave'; end if;
  raise notice 'PASS 7 viewer read-only';
end $$;
reset role;

-- TEST 8: owner approves leave; sees team attendance; rival sees nothing.
set local "request.jwt.claim.sub" = '30000000-0000-0000-0000-000000000001';
set local role authenticated;
update public.leave_requests set status = 'approved', decided_by = auth.uid(), decided_at = now();
do $$ declare n int; begin
  select count(*) into n from public.leave_requests where status = 'approved'; if n <> 1 then raise exception 'FAIL owner approve %', n; end if;
  select count(*) into n from public.attendance; if n <> 1 then raise exception 'FAIL owner attendance %', n; end if;
  raise notice 'PASS 8 owner manages team';
end $$;
reset role;
set local "request.jwt.claim.sub" = '30000000-0000-0000-0000-000000000009';
set local role authenticated;
do $$ declare n int; begin
  select (select count(*) from public.deals) + (select count(*) from public.orders) + (select count(*) from public.deliveries)
       + (select count(*) from public.business_events where business_id = 'b0000000-0000-0000-0000-000000000001') into n;
  if n <> 0 then raise exception 'FAIL rival sees % rows', n; end if;
  raise notice 'PASS 9 tenant isolation';
end $$;
reset role;

-- TEST 10: assigning work to a non-member is rejected; public tracking hides GPS once delivered.
do $$ begin
  insert into public.tasks (business_id, title, assignee_user_id) values ('b0000000-0000-0000-0000-000000000001', 'x', '30000000-0000-0000-0000-000000000009');
  raise exception 'FAIL non-member assignee';
exception when sqlstate 'P0001' then
  if sqlerrm like 'FAIL%' then raise; end if;
end $$;
do $$ declare r record; begin
  select * into r from public.public_delivery_status((select tracking_token from public.deliveries where id = 'f1000000-0000-0000-0000-000000000001'));
  if r.status <> 'delivered' or r.last_lat is not null then raise exception 'FAIL tracking %', r; end if;
  raise notice 'PASS 10 assignee guard + public tracking';
end $$;
rollback;
