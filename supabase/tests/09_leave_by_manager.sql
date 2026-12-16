-- Managers record leave for an employee; employees cannot record it for others.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('90000000-0000-0000-0000-000000000001', 'owner@lv.test'),
  ('90000000-0000-0000-0000-000000000002', 'ali@lv.test'),
  ('90000000-0000-0000-0000-000000000003', 'sara@lv.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = '90000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('b9000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000001', 'LV Co');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('b9000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000002', 'staff'),
  ('b9000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000003', 'staff');
set local "request.jwt.claim.sub" = '90000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.employees (business_id, user_id, employee_code, full_name, email, annual_leave_days)
  values ('b9000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000002', 'x', 'Ali', 'ali@lv.test', 5);
insert into public.leave_requests (business_id, user_id, kind, start_date, end_date)
  values ('b9000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000002', 'annual', '2027-02-01', '2027-02-02');
update public.leave_requests set status = 'approved' where user_id = '90000000-0000-0000-0000-000000000002';
do $$ begin
  if (select annual_leave_days from public.employees) <> 3 then raise exception 'FAIL manager-recorded leave not deducted'; end if;
  raise notice 'PASS 1 manager records leave';
end $$;
reset role;
set local "request.jwt.claim.sub" = '90000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  begin
    insert into public.leave_requests (business_id, user_id, kind, start_date, end_date)
      values ('b9000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000002', 'sick', '2027-03-01', '2027-03-01');
    raise exception 'FAIL staff recorded leave for a colleague';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS 2 staff cannot record for others';
end $$;
reset role;
rollback;
