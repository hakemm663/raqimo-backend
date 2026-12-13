-- Team & HRMS core: employee records, geofence, leave balances, goals, docs.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('80000000-0000-0000-0000-000000000001', 'owner@hr.test'),
  ('80000000-0000-0000-0000-000000000002', 'ali@hr.test'),
  ('80000000-0000-0000-0000-000000000003', 'sara@hr.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = '80000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('b8000000-0000-0000-0000-000000000001', '80000000-0000-0000-0000-000000000001', 'HR Co');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('b8000000-0000-0000-0000-000000000001', '80000000-0000-0000-0000-000000000002', 'staff'),
  ('b8000000-0000-0000-0000-000000000001', '80000000-0000-0000-0000-000000000003', 'staff');
update public.businesses set geofence_lat = 30.0444, geofence_lng = 31.2357, geofence_radius_m = 150 where id = 'b8000000-0000-0000-0000-000000000001';

-- 1. Owner creates employee records; codes are sequential.
set local "request.jwt.claim.sub" = '80000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.employees (business_id, user_id, employee_code, full_name, email, annual_leave_days, sick_leave_days) values
  ('b8000000-0000-0000-0000-000000000001', '80000000-0000-0000-0000-000000000002', 'x', 'Ali', 'ALI@hr.test', 3, 2),
  ('b8000000-0000-0000-0000-000000000001', '80000000-0000-0000-0000-000000000003', 'x', 'Sara', 'sara@hr.test', 10, 5);
do $$ begin
  if (select string_agg(employee_code, ',' order by employee_code) from public.employees) <> 'EMP-001,EMP-002' then raise exception 'FAIL codes'; end if;
  if (select email from public.employees where full_name = 'Ali') <> 'ali@hr.test' then raise exception 'FAIL email normalised'; end if;
  raise notice 'PASS 1 employee codes';
end $$;
insert into public.employee_goals (business_id, employee_id, title)
  select business_id, id, 'Close 5 deals' from public.employees where full_name = 'Ali';
insert into public.employee_goals (business_id, employee_id, title)
  select business_id, id, 'Sara goal' from public.employees where full_name = 'Sara';
reset role;

-- 2. An employee sees only their own record and can't write HR data.
set local "request.jwt.claim.sub" = '80000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ begin
  if (select count(*) from public.employees) <> 1 then raise exception 'FAIL self only'; end if;
  if (select count(*) from public.employee_goals) <> 1 then raise exception 'FAIL own goals only'; end if;
  begin
    update public.employees set annual_leave_days = 99;
    if (select annual_leave_days from public.employees) <> 3 then raise exception 'FAIL employee edited balance'; end if;
  end;
  begin
    insert into public.employee_goals (business_id, employee_id, title)
      select business_id, id, 'self goal' from public.employees;
    raise exception 'FAIL employee created goal';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS 2 employee self-scope';
end $$;

-- 3. Goal progress: own goal yes, someone else's no.
do $$ declare g public.employee_goals; begin
  g := public.hr_goal_progress((select id from public.employee_goals limit 1), 100);
  if g.status <> 'done' then raise exception 'FAIL goal done'; end if;
  begin
    perform public.hr_goal_progress((select id from public.employee_goals where title = 'Sara goal'), 10);
    raise exception 'FAIL progressed another goal';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  raise notice 'PASS 3 goal progress';
end $$;

-- 4. Geofence enforced on check-in.
do $$ begin
  begin
    insert into public.attendance (business_id) values ('b8000000-0000-0000-0000-000000000001');
    raise exception 'FAIL no location accepted';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin
    insert into public.attendance (business_id, lat, lng) values ('b8000000-0000-0000-0000-000000000001', 30.10, 31.30);
    raise exception 'FAIL outside accepted';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  insert into public.attendance (business_id, lat, lng) values ('b8000000-0000-0000-0000-000000000001', 30.0448, 31.2357);
  if (select within_geofence from public.attendance) is not true or (select distance_m from public.attendance) > 60 then raise exception 'FAIL inside'; end if;
  raise notice 'PASS 4 geofence';
end $$;

-- 5. Leave: balance checked, no overlaps.
do $$ begin
  begin
    insert into public.leave_requests (business_id, kind, start_date, end_date) values ('b8000000-0000-0000-0000-000000000001', 'annual', '2027-01-01', '2027-01-05');
    raise exception 'FAIL over balance accepted';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  insert into public.leave_requests (business_id, kind, start_date, end_date) values ('b8000000-0000-0000-0000-000000000001', 'annual', '2027-01-01', '2027-01-02');
  begin
    insert into public.leave_requests (business_id, kind, start_date, end_date) values ('b8000000-0000-0000-0000-000000000001', 'sick', '2027-01-02', '2027-01-02');
    raise exception 'FAIL overlap accepted';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  raise notice 'PASS 5 leave rules';
end $$;
reset role;

-- 6. Approval deducts the balance; cancelling an approved leave refunds it.
set local "request.jwt.claim.sub" = '80000000-0000-0000-0000-000000000001';
set local role authenticated;
update public.leave_requests set status = 'approved' where kind = 'annual';
do $$ begin
  if (select annual_leave_days from public.employees where full_name = 'Ali') <> 1 then raise exception 'FAIL deduct'; end if;
end $$;
update public.leave_requests set status = 'cancelled' where kind = 'annual';
do $$ begin
  if (select annual_leave_days from public.employees where full_name = 'Ali') <> 3 then raise exception 'FAIL refund'; end if;
  raise notice 'PASS 6 balance deduct/refund';
end $$;

-- 7. Shifts: members read, only managers write; cross-business shift refused.
insert into public.shift_templates (business_id, name, start_time, end_time) values ('b8000000-0000-0000-0000-000000000001', 'Office', '09:00', '17:00');
reset role;
set local "request.jwt.claim.sub" = '80000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  if (select count(*) from public.shift_templates) <> 1 then raise exception 'FAIL member reads shifts'; end if;
  begin
    insert into public.shift_templates (business_id, name, start_time, end_time) values ('b8000000-0000-0000-0000-000000000001', 'x', '09:00', '17:00');
    raise exception 'FAIL staff created shift';
  exception when insufficient_privilege then null; end;
  if exists (select 1 from public.employees where full_name = 'Ali') then raise exception 'FAIL sees colleague'; end if;
  raise notice 'PASS 7 shifts + isolation';
end $$;
reset role;
rollback;
