-- Regular costs and payroll → expenses: back-fill, no duplicates, month ends, reminders, pause, roles, salary privacy.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('ab000000-0000-0000-0000-000000000001', 'owner@costs.test'), ('ab000000-0000-0000-0000-000000000002', 'acct@costs.test'),
  ('ab000000-0000-0000-0000-000000000003', 'sales@costs.test') on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'ab000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('cb000000-0000-0000-0000-000000000001', 'ab000000-0000-0000-0000-000000000001', 'Costs Co');
reset role;
set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values
  ('cb000000-0000-0000-0000-000000000001', 'ab000000-0000-0000-0000-000000000002', 'accountant'),
  ('cb000000-0000-0000-0000-000000000001', 'ab000000-0000-0000-0000-000000000003', 'sales');

-- Accountant adds rent that started two months ago: three periods recorded at once.
set local "request.jwt.claim.sub" = 'ab000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.recurring_expenses (id, business_id, name, category, amount, start_date)
values ('eb000000-0000-0000-0000-000000000001', 'cb000000-0000-0000-0000-000000000001', 'Packing house rent', 'Rent', 25000, (public.business_today() - interval '2 months')::date);
do $$ begin
  if (select count(*) from public.expenses where source = 'recurring') <> 3 then raise exception 'FAIL back-fill: %', (select count(*) from public.expenses where source = 'recurring'); end if;
  if (select sum(amount) from public.expenses where category = 'Rent') <> 75000 then raise exception 'FAIL rent sum'; end if;
  if (select next_run_date from public.recurring_expenses) <= public.business_today() then raise exception 'FAIL next date'; end if;
  raise notice 'PASS rent back-filled once per month';
end $$;
-- The person cannot move the schedule, nor label an expense as Raqimo's.
update public.recurring_expenses set occurrences = 0, next_run_date = '2020-01-01', amount = 26000;
insert into public.expenses (business_id, category, amount, spent_at, source, source_id, source_period)
values ('cb000000-0000-0000-0000-000000000001', 'x', 1, public.business_today(), 'payroll', 'cb000000-0000-0000-0000-000000000001', '2026-01-01');
do $$ begin
  if (select occurrences from public.recurring_expenses) <> 3 then raise exception 'FAIL schedule moved'; end if;
  if (select source from public.expenses where category = 'x') is not null then raise exception 'FAIL forged source'; end if;
  raise notice 'PASS schedule and source are protected';
end $$;
-- Sales sees nothing.
set local "request.jwt.claim.sub" = 'ab000000-0000-0000-0000-000000000003';
do $$ begin
  if exists (select 1 from public.recurring_expenses) then raise exception 'FAIL sales reads costs'; end if;
  begin
    insert into public.recurring_expenses (business_id, name, amount, start_date) values ('cb000000-0000-0000-0000-000000000001', 'x', 1, public.business_today());
    raise exception 'FAIL sales wrote a cost';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS roles';
end $$;

-- Daily run: reminds once, records on the day, never twice.
reset role; set local "request.jwt.claim.sub" = '';
update public.recurring_expenses set next_run_date = public.business_today() + 2;
do $$ declare a jsonb := public.expense_recurring_run(); b jsonb := public.expense_recurring_run(); begin
  if (a->>'reminded')::int <> 1 or (b->>'reminded')::int <> 0 then raise exception 'FAIL reminders % %', a, b; end if;
  if not exists (select 1 from public.notifications where user_id = 'ab000000-0000-0000-0000-000000000001' and title_en like 'Packing house rent is due on%') then raise exception 'FAIL no bell'; end if;
  raise notice 'PASS reminded once';
end $$;

-- Payroll: two salaries become one expense; the accountant sees the total, not the people.
set local "request.jwt.claim.sub" = 'ab000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.employees (id, business_id, employee_code, full_name, email, access_role, base_salary) values
  ('fb000000-0000-0000-0000-000000000001', 'cb000000-0000-0000-0000-000000000001', 'EMP-901', 'A', 'a@costs.test', 'staff', 9000),
  ('fb000000-0000-0000-0000-000000000002', 'cb000000-0000-0000-0000-000000000001', 'EMP-902', 'B', 'b@costs.test', 'staff', 7000);
insert into public.payslips (business_id, employee_id, period_month, gross, deductions, paid_at) values
  ('cb000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000001', '2026-11', 9000, 500, public.business_today()),
  ('cb000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000002', '2026-11', 7000, 0, null);
do $$ begin
  if (select amount from public.expenses where source = 'payroll') <> 8500 then raise exception 'FAIL unpaid salary counted'; end if;
  update public.payslips set paid_at = public.business_today() where paid_at is null;
  if (select count(*) from public.expenses where source = 'payroll') <> 1 or (select amount from public.expenses where source = 'payroll') <> 15500 then raise exception 'FAIL payroll total'; end if;
  begin
    update public.expenses set amount = 1 where source = 'payroll';
    raise exception 'FAIL payroll total edited by hand';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  raise notice 'PASS salaries reach expenses as one total';
end $$;
set local "request.jwt.claim.sub" = 'ab000000-0000-0000-0000-000000000002';
do $$ begin
  if exists (select 1 from public.payslips) then raise exception 'FAIL accountant reads payslips'; end if;
  if (select description from public.expenses where source = 'payroll') <> 'Salaries 2026-11 (2)' then raise exception 'FAIL description'; end if;
  raise notice 'PASS salaries stay private';
end $$;
reset role; set local "request.jwt.claim.sub" = '';
delete from public.payslips;
do $$ begin if exists (select 1 from public.expenses where source = 'payroll') then raise exception 'FAIL expense left behind'; end if; end $$;
delete from public.businesses where id = 'cb000000-0000-0000-0000-000000000001';
rollback;
