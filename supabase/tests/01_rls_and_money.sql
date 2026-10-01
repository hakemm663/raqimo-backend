-- Verifies the two properties the whole product rests on:
--   1. money arithmetic is correct and owned by the database
--   2. one business can never read or write another's data
--
-- NOTE: this must run inside a transaction and as the non-superuser
-- `authenticated` role. A superuser bypasses row level security entirely,
-- so running these checks as `postgres` would pass while proving nothing.
\set ON_ERROR_STOP on

-- Privileges Supabase grants for you; needed by the local shim.
grant usage on schema public to anon, authenticated;
grant all on all tables in schema public to authenticated;
grant all on all sequences in schema public to authenticated;
-- (function EXECUTE grants come from the migrations themselves — re-granting
--  everything here would hide privilege bugs)

insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'karim@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'rival@example.com')
on conflict do nothing;

begin;

-- =====================================================================
-- USER A
-- =====================================================================
set local "request.jwt.claim.sub" = '11111111-1111-1111-1111-111111111111';
set local role authenticated;

insert into public.businesses (id, owner_id, name, default_vat_rate)
values ('aaaaaaaa-0000-0000-0000-000000000001',
        '11111111-1111-1111-1111-111111111111',
        'Karim Trading', 14.00);

insert into public.customers (id, business_id, code, name)
values ('cccccccc-0000-0000-0000-000000000001',
        'aaaaaaaa-0000-0000-0000-000000000001', 'CUST-0001', 'Ahmed Trading');

insert into public.invoices (id, business_id, customer_id, status, discount_amount, vat_rate, due_date)
values ('dddddddd-0000-0000-0000-000000000001',
        'aaaaaaaa-0000-0000-0000-000000000001',
        'cccccccc-0000-0000-0000-000000000001',
        'sent', 115.00, 14.00, current_date + 15);

insert into public.invoice_items (invoice_id, description, quantity, unit_price, position) values
  ('dddddddd-0000-0000-0000-000000000001', 'Laptop Stand',   2, 350.00, 0),
  ('dddddddd-0000-0000-0000-000000000001', 'Wireless Mouse', 1, 450.00, 1);

\echo ''
\echo '--- TEST 1: invoice numbering + computed money ---'
select invoice_number, subtotal, discount_amount, vat_amount, total, status
  from public.invoices where id = 'dddddddd-0000-0000-0000-000000000001';

do $$
declare r record;
begin
  select * into r from public.invoices where id = 'dddddddd-0000-0000-0000-000000000001';
  -- 2*350 + 1*450 = 1150 ; (1150-115)*0.14 = 144.90 ; total = 1179.90
  if r.subtotal   <> 1150.00 then raise exception 'FAIL subtotal: %', r.subtotal; end if;
  if r.vat_amount <> 144.90  then raise exception 'FAIL vat: %', r.vat_amount; end if;
  if r.total      <> 1179.90 then raise exception 'FAIL total: %', r.total; end if;
  if r.invoice_number !~ '^INV-\d{4}-0001$' then raise exception 'FAIL number: %', r.invoice_number; end if;
  raise notice 'PASS  money arithmetic and invoice numbering';
end $$;

\echo '--- TEST 2: a client cannot write a wrong total ---'
update public.invoices set total = 1.00, subtotal = 1.00
 where id = 'dddddddd-0000-0000-0000-000000000001';
update public.invoice_items set quantity = quantity
 where invoice_id = 'dddddddd-0000-0000-0000-000000000001';
do $$
declare v numeric;
begin
  select total into v from public.invoices where id = 'dddddddd-0000-0000-0000-000000000001';
  if v <> 1179.90 then raise exception 'FAIL total not re-derived: %', v; end if;
  raise notice 'PASS  totals are database-owned, not client-supplied';
end $$;

\echo '--- TEST 3: payment lifecycle ---'
insert into public.payments (business_id, invoice_id, amount, method)
values ('aaaaaaaa-0000-0000-0000-000000000001','dddddddd-0000-0000-0000-000000000001', 500.00, 'instapay');
do $$
declare s public.invoice_status;
begin
  select status into s from public.invoices where id='dddddddd-0000-0000-0000-000000000001';
  if s <> 'partial' then raise exception 'FAIL expected partial, got %', s; end if;
  raise notice 'PASS  partial payment sets status = partial';
end $$;

insert into public.payments (business_id, invoice_id, amount, method)
values ('aaaaaaaa-0000-0000-0000-000000000001','dddddddd-0000-0000-0000-000000000001', 679.90, 'cash');
do $$
declare s public.invoice_status;
begin
  select status into s from public.invoices where id='dddddddd-0000-0000-0000-000000000001';
  if s <> 'paid' then raise exception 'FAIL expected paid, got %', s; end if;
  raise notice 'PASS  settling the balance closes the invoice';
end $$;

\echo '--- TEST 4: numbering increments per business ---'
insert into public.invoices (business_id, customer_id)
values ('aaaaaaaa-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-000000000001');
do $$
declare n text;
begin
  select invoice_number into n from public.invoices
   where business_id='aaaaaaaa-0000-0000-0000-000000000001'
   order by created_at desc limit 1;
  if n !~ '^INV-\d{4}-0002$' then raise exception 'FAIL second number: %', n; end if;
  raise notice 'PASS  invoice numbering increments per business per year';
end $$;

\echo '--- TEST 5: deterministic analytics ---'
select jsonb_pretty(public.business_summary('aaaaaaaa-0000-0000-0000-000000000001',
                                            current_date - 30, current_date)) as summary;

\echo '--- TEST 6: public share link ---'
do $$
declare tok text; j jsonb;
begin
  select public_share_token into tok from public.invoices
   where id='dddddddd-0000-0000-0000-000000000001';
  select public.public_invoice(tok) into j;
  if j is null then raise exception 'FAIL public_invoice returned null'; end if;
  if jsonb_array_length(j->'items') <> 2 then raise exception 'FAIL item count'; end if;
  if (j->'business') ? 'bank_account_number' then
    raise exception 'FAIL public payload leaks the raw bank account number'; end if;
  raise notice 'PASS  public invoice link works and withholds the account number';
end $$;

-- =====================================================================
-- USER B — an unrelated account, same database
-- =====================================================================
\echo '--- TEST 7: tenant isolation on read ---'
reset role;
set local "request.jwt.claim.sub" = '22222222-2222-2222-2222-222222222222';
set local role authenticated;

do $$
declare c int;
begin
  select count(*) into c from public.businesses;
  if c <> 0 then raise exception 'FAIL user B sees % businesses', c; end if;
  select count(*) into c from public.invoices;
  if c <> 0 then raise exception 'FAIL user B sees % invoices', c; end if;
  select count(*) into c from public.customers;
  if c <> 0 then raise exception 'FAIL user B sees % customers', c; end if;
  select count(*) into c from public.invoice_items;
  if c <> 0 then raise exception 'FAIL user B sees % invoice items', c; end if;
  select count(*) into c from public.payments;
  if c <> 0 then raise exception 'FAIL user B sees % payments', c; end if;
  raise notice 'PASS  user B is blind to every one of user A''s tables';
end $$;

\echo '--- TEST 8: tenant isolation on write ---'
do $$
begin
  begin
    insert into public.customers (business_id, code, name)
    values ('aaaaaaaa-0000-0000-0000-000000000001', 'HACK-1', 'Injected');
    raise exception 'FAIL user B wrote into user A''s business';
  exception when insufficient_privilege then
    raise notice 'PASS  cross-tenant insert rejected by RLS';
  end;
end $$;

\echo '--- TEST 9: user B cannot aggregate user A''s money ---'
do $$
declare j jsonb;
begin
  select public.business_summary('aaaaaaaa-0000-0000-0000-000000000001',
                                 current_date - 30, current_date) into j;
  if (j->>'revenue')::numeric <> 0 then
    raise exception 'FAIL user B read revenue % from another business', j->>'revenue'; end if;
  raise notice 'PASS  analytics functions respect row level security';
end $$;

rollback;

\echo ''
\echo '=========================================='
\echo '  ALL DATABASE TESTS PASSED'
\echo '=========================================='
