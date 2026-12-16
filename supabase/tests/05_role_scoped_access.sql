-- Role-scoped access: field roles vs the finance ledger; self-service column guards.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('40000000-0000-0000-0000-000000000001', 'owner@rs.test'),
  ('40000000-0000-0000-0000-000000000002', 'sales@rs.test'),
  ('40000000-0000-0000-0000-000000000003', 'courier@rs.test'),
  ('40000000-0000-0000-0000-000000000004', 'staff@rs.test'),
  ('40000000-0000-0000-0000-000000000005', 'accountant@rs.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = '40000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, geofence_lat, geofence_lng, geofence_radius_m)
  values ('b4000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'Delta Pharmacy', 30.0444, 31.2357, 200);
insert into public.customers (id, business_id, code, name) values ('c4000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'C-RS-1', 'Omar');
insert into public.invoices (id, business_id, customer_id, due_date)
  values ('14000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000001', current_date + 7);
insert into public.expenses (business_id, category, amount) values ('b4000000-0000-0000-0000-000000000001', 'rent', 500);
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('b4000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', 'sales'),
  ('b4000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000003', 'courier'),
  ('b4000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000004', 'staff'),
  ('b4000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000005', 'accountant');

-- TEST 1: ledger visibility by role.
do $$
declare who text[][] := array[
  -- user, invoices, expenses, customers
  ['40000000-0000-0000-0000-000000000005','1','1','1'],
  ['40000000-0000-0000-0000-000000000002','1','0','1'],
  ['40000000-0000-0000-0000-000000000004','0','0','1'],
  ['40000000-0000-0000-0000-000000000003','0','0','0']];
  w text[]; ni int; ne int; nc int;
begin
  foreach w slice 1 in array who loop
    perform set_config('request.jwt.claim.sub', w[1], true);
    set local role authenticated;
    select count(*) into ni from public.invoices;
    select count(*) into ne from public.expenses;
    select count(*) into nc from public.customers;
    reset role;
    if ni <> w[2]::int or ne <> w[3]::int or nc <> w[4]::int then
      raise exception 'FAIL visibility for % → inv % exp % cust %', w[1], ni, ne, nc;
    end if;
  end loop;
  raise notice 'PASS 1 finance ledger scoped by role';
end $$;

-- TEST 2: courier may advance status + GPS; may not edit the address.
set local "request.jwt.claim.sub" = '40000000-0000-0000-0000-000000000004';
set local role authenticated;
insert into public.deliveries (id, business_id, courier_user_id, status, address, recipient_name)
  values ('f4000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000003', 'assigned', 'Dokki', 'Omar');
reset role;
set local "request.jwt.claim.sub" = '40000000-0000-0000-0000-000000000003';
set local role authenticated;
update public.deliveries set status = 'in_transit', last_lat = 30.04, last_lng = 31.21 where id = 'f4000000-0000-0000-0000-000000000001';
do $$ declare r record; begin
  select * into r from public.deliveries where id = 'f4000000-0000-0000-0000-000000000001';
  if r.status <> 'in_transit' or r.last_seen_at is null then raise exception 'FAIL courier progress %', r; end if;
  begin
    update public.deliveries set address = 'Elsewhere' where id = 'f4000000-0000-0000-0000-000000000001';
    raise exception 'FAIL courier edited the address';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  update public.deliveries set status = 'delivered' where id = 'f4000000-0000-0000-0000-000000000001';
  select * into r from public.deliveries where id = 'f4000000-0000-0000-0000-000000000001';
  if r.delivered_at is null then raise exception 'FAIL delivered_at not stamped'; end if;
  begin
    update public.deliveries set status = 'in_transit' where id = 'f4000000-0000-0000-0000-000000000001';
    raise exception 'FAIL reopened a closed delivery';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  raise notice 'PASS 2 courier column guard';
end $$;

-- TEST 3: attendance is stamped by the DB; geofence computed; clock-out once.
insert into public.attendance (business_id, lat, lng, clock_in_at)
  values ('b4000000-0000-0000-0000-000000000001', 30.0450, 31.2360, now() - interval '5 hours');
do $$ declare r record; begin
  select * into r from public.attendance where user_id = '40000000-0000-0000-0000-000000000003';
  if r.within_geofence is not true or r.clock_in_at < now() - interval '1 minute' then raise exception 'FAIL attendance stamp %', r; end if;
  update public.attendance set clock_out_at = now() - interval '9 hours' where id = r.id;
  select * into r from public.attendance where id = r.id;
  if r.clock_out_at < now() - interval '1 minute' then raise exception 'FAIL clock-out time forged'; end if;
  begin
    update public.attendance set clock_out_at = now() where id = r.id;
    raise exception 'FAIL clocked out twice';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  raise notice 'PASS 3 attendance stamped + geofence';
end $$;
reset role;

-- TEST 4: an assignee moves their task but can't rewrite it; manager can.
set local "request.jwt.claim.sub" = '40000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.tasks (id, business_id, title, assignee_user_id)
  values ('74000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'Restock shelf A', '40000000-0000-0000-0000-000000000004');
reset role;
set local "request.jwt.claim.sub" = '40000000-0000-0000-0000-000000000004';
set local role authenticated;
update public.tasks set status = 'done' where id = '74000000-0000-0000-0000-000000000001';
do $$ begin
  if not exists (select 1 from public.tasks where id = '74000000-0000-0000-0000-000000000001' and status = 'done') then raise exception 'FAIL assignee status'; end if;
  begin
    update public.tasks set title = 'Nothing to do' where id = '74000000-0000-0000-0000-000000000001';
    raise exception 'FAIL assignee rewrote the task';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  raise notice 'PASS 4 task assignee guard';
end $$;

-- TEST 5: leave decision stamped by the DB.
insert into public.leave_requests (id, business_id, start_date, end_date, kind)
  values ('84000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', current_date + 3, current_date + 4, 'annual');
reset role;
set local "request.jwt.claim.sub" = '40000000-0000-0000-0000-000000000001';
set local role authenticated;
update public.leave_requests set status = 'approved' where id = '84000000-0000-0000-0000-000000000001';
do $$ declare r record; begin
  select * into r from public.leave_requests where id = '84000000-0000-0000-0000-000000000001';
  if r.decided_by <> '40000000-0000-0000-0000-000000000001' or r.decided_at is null then raise exception 'FAIL leave stamp %', r; end if;
  raise notice 'PASS 5 leave decision stamped';
end $$;
reset role;
rollback;
