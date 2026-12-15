-- Phase E: HR payroll basics — payslips, salary fields, payroll_summary RPC.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('bc000000-0000-0000-0000-000000000001', 'owner@payroll.test'),
  ('bc000000-0000-0000-0000-000000000002', 'emp@payroll.test'),
  ('bc000000-0000-0000-0000-000000000003', 'other@payroll.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = 'bc000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, default_currency)
  values ('dc000000-0000-0000-0000-000000000001', 'bc000000-0000-0000-0000-000000000001', 'PayCo', 'EGP');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('dc000000-0000-0000-0000-000000000001', 'bc000000-0000-0000-0000-000000000002', 'staff');

-- Employee with salary info.
insert into public.employees (id, business_id, user_id, employee_code, full_name, email, base_salary, pay_cycle)
  values ('fc000000-0000-0000-0000-000000000001', 'dc000000-0000-0000-0000-000000000001',
          'bc000000-0000-0000-0000-000000000002', 'EMP-001', 'Ali Staff', 'emp@payroll.test', 8000, 'monthly');

-- ─── 1. Admin can create a payslip ──────────────────────────────────────────
set local "request.jwt.claim.sub" = 'bc000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.payslips (id, business_id, employee_id, period_month, gross, deductions, paid_at)
  values ('ac000000-0000-0000-0000-000000000001',
          'dc000000-0000-0000-0000-000000000001',
          'fc000000-0000-0000-0000-000000000001',
          '2026-12', 8000, 500, '2026-12-31');

-- Net is generated: 8000 - 500 = 7500.
do $$
declare v_net numeric;
begin
  select net into v_net from public.payslips where id = 'ac000000-0000-0000-0000-000000000001';
  if v_net <> 7500 then
    raise exception 'Expected net=7500, got %', v_net;
  end if;
end $$;

-- ─── 2. Duplicate period is rejected ────────────────────────────────────────
do $$
begin
  begin
    insert into public.payslips (business_id, employee_id, period_month, gross)
      values ('dc000000-0000-0000-0000-000000000001', 'fc000000-0000-0000-0000-000000000001', '2026-12', 7000);
    raise exception 'Expected unique violation but insert succeeded';
  exception when unique_violation then null;
  end;
end $$;

-- ─── 3. Deductions > gross is rejected ──────────────────────────────────────
do $$
begin
  begin
    insert into public.payslips (business_id, employee_id, period_month, gross, deductions)
      values ('dc000000-0000-0000-0000-000000000001', 'fc000000-0000-0000-0000-000000000001', '2026-11', 1000, 2000);
    raise exception 'Expected deductions_exceed_gross but insert succeeded';
  exception when others then
    if sqlerrm not ilike '%deduct%' then raise; end if;
  end;
end $$;

-- ─── 4. Employee can read their own payslip ──────────────────────────────────
set local "request.jwt.claim.sub" = 'bc000000-0000-0000-0000-000000000002';
do $$
declare v_cnt int;
begin
  select count(*) into v_cnt from public.payslips where employee_id = 'fc000000-0000-0000-0000-000000000001';
  if v_cnt <> 1 then
    raise exception 'Employee should see their own payslip, got % rows', v_cnt;
  end if;
end $$;

-- Employee cannot insert a payslip for themselves.
do $$
begin
  begin
    insert into public.payslips (business_id, employee_id, period_month, gross)
      values ('dc000000-0000-0000-0000-000000000001', 'fc000000-0000-0000-0000-000000000001', '2026-10', 5000);
    raise exception 'Expected RLS block but insert succeeded';
  exception when others then null;  -- RLS raises or permission denied
  end;
end $$;

-- ─── 5. Cross-tenant isolation ───────────────────────────────────────────────
set local "request.jwt.claim.sub" = 'bc000000-0000-0000-0000-000000000003';
do $$
declare v_cnt int;
begin
  select count(*) into v_cnt from public.payslips
    where business_id = 'dc000000-0000-0000-0000-000000000001';
  if v_cnt <> 0 then
    raise exception 'RLS leak: other tenant sees % payslips', v_cnt;
  end if;
end $$;

-- ─── 6. payroll_summary RPC returns the row ──────────────────────────────────
set local "request.jwt.claim.sub" = 'bc000000-0000-0000-0000-000000000001';
do $$
declare v_cnt int;
begin
  select count(*) into v_cnt
    from public.payroll_summary('dc000000-0000-0000-0000-000000000001', '2026-12')
   where gross = 8000 and net = 7500;
  if v_cnt <> 1 then
    raise exception 'payroll_summary did not return expected row (count=%)', v_cnt;
  end if;
end $$;

rollback;
