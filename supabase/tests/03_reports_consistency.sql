-- Proves 20261001000300_reports_consistency.sql: every secondary report uses
-- the business currency only, never counts drafts as owed, and is scoped to
-- the caller's own business. Runs as `authenticated`; everything rolls back.
\set ON_ERROR_STOP on

grant usage on schema public to anon, authenticated;
grant all on all tables in schema public to authenticated;
grant all on all sequences in schema public to authenticated;

insert into auth.users (id, email) values
  ('41111111-1111-1111-1111-111111111111', 'reports-owner@example.com'),
  ('42222222-2222-2222-2222-222222222222', 'reports-other@example.com')
on conflict do nothing;

begin;

set local "request.jwt.claim.sub" = '41111111-1111-1111-1111-111111111111';
set local role authenticated;

insert into public.businesses (id, owner_id, name, default_vat_rate)
values ('a1000000-0000-0000-0000-000000000001', '41111111-1111-1111-1111-111111111111', 'Reports Co', 0);
insert into public.customers (id, business_id, code, name) values
  ('c1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'C-A', 'Nour'),
  ('c1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001', 'C-B', 'Karim');

-- Nour: one EGP invoice for 1000, overdue by 40 days, 250 paid.
insert into public.invoices (id, business_id, customer_id, status, vat_rate, issue_date, due_date)
values ('e1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
        'c1000000-0000-0000-0000-000000000001', 'sent', 0, public.business_today() - 50, public.business_today() - 40);
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position)
values ('e1000000-0000-0000-0000-000000000001', 'Photography', 1, 1000, 0);
insert into public.payments (business_id, invoice_id, amount, method)
values ('a1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000001', 250, 'cash');

-- Nour: a draft for 9999 — not owed, not invoiced.
insert into public.invoices (id, business_id, customer_id, status, vat_rate, issue_date)
values ('e1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000001',
        'c1000000-0000-0000-0000-000000000001', 'draft', 0, public.business_today() - 5);
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position)
values ('e1000000-0000-0000-0000-000000000002', 'Draft job', 1, 9999, 0);

-- Karim: a USD invoice for 500 — a different currency, kept out of EGP totals.
insert into public.invoices (id, business_id, customer_id, status, vat_rate, currency, issue_date, due_date)
values ('e1000000-0000-0000-0000-000000000003', 'a1000000-0000-0000-0000-000000000001',
        'c1000000-0000-0000-0000-000000000002', 'sent', 0, 'USD', public.business_today() - 5, public.business_today() + 10);
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position)
values ('e1000000-0000-0000-0000-000000000003', 'Consulting', 1, 500, 0);

-- Karim: an EGP invoice for 300 issued 6 days ago and paid in full today.
insert into public.invoices (id, business_id, customer_id, status, vat_rate, issue_date, due_date)
values ('e1000000-0000-0000-0000-000000000004', 'a1000000-0000-0000-0000-000000000001',
        'c1000000-0000-0000-0000-000000000002', 'sent', 0, public.business_today() - 6, public.business_today() + 8);
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position)
values ('e1000000-0000-0000-0000-000000000004', 'Retouching', 1, 300, 0);
insert into public.payments (business_id, invoice_id, amount, method)
values ('a1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000004', 300, 'instapay');

-- Expenses: 200 EGP rent, 50 USD software (kept out of EGP breakdown).
insert into public.expenses (business_id, category, amount, spent_at)
values ('a1000000-0000-0000-0000-000000000001', 'Rent', 200, public.business_today());
insert into public.expenses (business_id, category, amount, currency, spent_at)
values ('a1000000-0000-0000-0000-000000000001', 'Software', 50, 'USD', public.business_today());

\echo '--- reports: business currency only, drafts are not owed'
do $$
declare r record; n int; total numeric; j jsonb;
begin
  -- Best customers: Nour 1000 invoiced (draft excluded), Karim 300 (USD excluded).
  select * into r from public.top_customers('a1000000-0000-0000-0000-000000000001', public.business_today() - 90, public.business_today(), 5)
   where name = 'Nour';
  if r.invoiced <> 1000 or r.outstanding <> 750 or r.oldest_overdue_days <> 40 then
    raise exception 'FAIL top_customers Nour: %', r; end if;
  select * into r from public.top_customers('a1000000-0000-0000-0000-000000000001', public.business_today() - 90, public.business_today(), 5)
   where name = 'Karim';
  if r.invoiced <> 300 or r.outstanding <> 0 then raise exception 'FAIL top_customers Karim: %', r; end if;

  -- Debtors: only Nour owes EGP.
  select count(*), sum(outstanding) into n, total from public.top_debtors('a1000000-0000-0000-0000-000000000001', 5);
  if n <> 1 or total <> 750 then raise exception 'FAIL top_debtors % %', n, total; end if;

  -- Aging: 750 in the 31–60 bucket, nothing else (USD invoice excluded).
  select sum(amount) into total from public.receivables_aging('a1000000-0000-0000-0000-000000000001');
  if total <> 750 then raise exception 'FAIL aging total %', total; end if;
  select * into r from public.receivables_aging('a1000000-0000-0000-0000-000000000001');
  if r.bucket <> '31_60' then raise exception 'FAIL aging bucket %', r; end if;

  -- Expenses by category: EGP rent only, 100%.
  select count(*), sum(amount) into n, total from public.expenses_by_category('a1000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today());
  if n <> 1 or total <> 200 then raise exception 'FAIL expenses_by_category % %', n, total; end if;

  -- Forecast: 750 expected, all of it overdue.
  j := public.cashflow_forecast('a1000000-0000-0000-0000-000000000001', 90);
  if (j->>'expected_total')::numeric <> 750 or (j->>'overdue_amount')::numeric <> 750 or j->>'currency' <> 'EGP' then
    raise exception 'FAIL forecast %', j; end if;

  -- Collection speed: Karim's invoice paid 6 days after issue, on time.
  j := public.collection_speed('a1000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today());
  if (j->>'paid_invoice_count')::int <> 1 or (j->>'avg_days')::numeric <> 6 or (j->>'on_time_count')::int <> 1 then
    raise exception 'FAIL collection_speed %', j; end if;

  raise notice 'PASS  reports agree with the canonical definitions';
end $$;

reset role;

\echo '--- reports: another tenant sees nothing'
set local "request.jwt.claim.sub" = '42222222-2222-2222-2222-222222222222';
set local role authenticated;
do $$
declare n int; j jsonb;
begin
  select count(*) into n from public.top_customers('a1000000-0000-0000-0000-000000000001', public.business_today() - 90, public.business_today(), 5);
  if n <> 0 then raise exception 'FAIL top_customers leaked % rows', n; end if;
  select count(*) into n from public.top_debtors('a1000000-0000-0000-0000-000000000001', 5);
  if n <> 0 then raise exception 'FAIL top_debtors leaked'; end if;
  select count(*) into n from public.receivables_aging('a1000000-0000-0000-0000-000000000001');
  if n <> 0 then raise exception 'FAIL aging leaked'; end if;
  select count(*) into n from public.expenses_by_category('a1000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today());
  if n <> 0 then raise exception 'FAIL expenses_by_category leaked'; end if;
  j := public.cashflow_forecast('a1000000-0000-0000-0000-000000000001', 90);
  if (j->>'expected_total')::numeric <> 0 then raise exception 'FAIL forecast leaked %', j; end if;
  j := public.collection_speed('a1000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today());
  if (j->>'paid_invoice_count')::int <> 0 then raise exception 'FAIL collection_speed leaked %', j; end if;
  raise notice 'PASS  reports are tenant-isolated';
end $$;
reset role;

rollback;
