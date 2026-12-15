-- Expense budgets: roles, unique per category, status math, warning/exceeded alerts once a month,
-- unusual expense flag (locked), tenant isolation.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('aa000000-0000-0000-0000-000000000001', 'owner@budget.test'),
  ('aa000000-0000-0000-0000-000000000002', 'acct@budget.test'),
  ('aa000000-0000-0000-0000-000000000003', 'sales@budget.test'),
  ('aa000000-0000-0000-0000-000000000004', 'other@budget.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'aa000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('ca000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000001', 'Budget Co');
reset role;
set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values
  ('ca000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000002', 'accountant'),
  ('ca000000-0000-0000-0000-000000000001', 'aa000000-0000-0000-0000-000000000003', 'sales');

-- Five usual fuel expenses earlier this half-year (100 each).
insert into public.expenses (business_id, category, amount, spent_at)
select 'ca000000-0000-0000-0000-000000000001', 'Fuel', 100, public.business_today() - (40 + g) from generate_series(1, 5) g;

-- Accountant sets budgets; duplicates refused; sales cannot.
set local "request.jwt.claim.sub" = 'aa000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.expense_budgets (id, business_id, category, amount, alert_pct) values
  ('ba000000-0000-0000-0000-000000000001', 'ca000000-0000-0000-0000-000000000001', 'Fuel', 1000, 80),
  ('ba000000-0000-0000-0000-000000000002', 'ca000000-0000-0000-0000-000000000001', null, 5000, 90);
do $$ begin
  begin
    insert into public.expense_budgets (business_id, category, amount) values ('ca000000-0000-0000-0000-000000000001', ' fuel ', 10);
    raise exception 'duplicate category budget accepted';
  exception when unique_violation then null; end;
end $$;
-- This month: 700 fuel (no alert), then 150 (85 % → warning), then 500 (unusual + exceeded).
insert into public.expenses (business_id, category, amount, spent_at) values ('ca000000-0000-0000-0000-000000000001', 'Fuel', 70, public.business_today());
do $$ begin
  if (select unusual from public.expenses where amount = 70) is not null then raise exception 'normal expense flagged'; end if;
end $$;
insert into public.expenses (business_id, category, amount, spent_at) values ('ca000000-0000-0000-0000-000000000001', 'fuel', 780, public.business_today());
insert into public.expenses (id, business_id, category, amount, spent_at) values
  ('ea000000-0000-0000-0000-000000000001', 'ca000000-0000-0000-0000-000000000001', 'Fuel', 500, public.business_today());
do $$ declare r jsonb; b jsonb; begin
  if (select (unusual->>'ratio')::numeric from public.expenses where id = 'ea000000-0000-0000-0000-000000000001') < 3 then raise exception 'unusual not flagged'; end if;
  insert into public.expenses (business_id, category, amount, spent_at) values ('ca000000-0000-0000-0000-000000000001', 'Fuel', 10, public.business_today());
  r := public.expense_budget_status('ca000000-0000-0000-0000-000000000001', null);
  select x into b from jsonb_array_elements(r->'budgets') x where x->>'category' = 'Fuel';
  if (b->>'spent')::numeric <> 1360 or b->>'status' <> 'exceeded' or (b->>'remaining')::numeric <> -360 then raise exception 'fuel status wrong: %', b; end if;
  select x into b from jsonb_array_elements(r->'budgets') x where x->>'category' is null;
  if (b->>'spent')::numeric <> 1360 or b->>'status' not in ('ok','on_track_to_exceed') then raise exception 'total status wrong: %', b; end if;
  -- Users cannot clear the flag or the alert months.
  update public.expenses set unusual = null where id = 'ea000000-0000-0000-0000-000000000001';
  if (select unusual from public.expenses where id = 'ea000000-0000-0000-0000-000000000001') is null then raise exception 'unusual flag writable'; end if;
  update public.expense_budgets set exceeded_month = null where id = 'ba000000-0000-0000-0000-000000000001';
  if (select exceeded_month from public.expense_budgets where id = 'ba000000-0000-0000-0000-000000000001') is null then raise exception 'alert month writable'; end if;
end $$;
reset role;

-- Owner was told once per level (service role reads the feed).
set local "request.jwt.claim.sub" = '';
do $$ declare n int; begin
  select count(*) into n from public.notifications where user_id = 'aa000000-0000-0000-0000-000000000001' and type = 'budget_warning';
  if n <> 1 then raise exception 'warnings: %', n; end if;
  select count(*) into n from public.notifications where user_id = 'aa000000-0000-0000-0000-000000000001' and type = 'budget_exceeded';
  if n <> 1 then raise exception 'exceeded alerts: %', n; end if;
  select count(*) into n from public.notifications where user_id = 'aa000000-0000-0000-0000-000000000001' and type = 'expense_unusual';
  if n < 1 then raise exception 'unusual not notified'; end if;
end $$;

set local "request.jwt.claim.sub" = 'aa000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.expense_budgets) then raise exception 'sales sees budgets'; end if;
  begin
    perform public.expense_budget_status('ca000000-0000-0000-0000-000000000001', null);
    raise exception 'sales read budget status';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
set local "request.jwt.claim.sub" = 'aa000000-0000-0000-0000-000000000004';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.expense_budgets) then raise exception 'outsider sees budgets'; end if;
end $$;
reset role;
rollback;
