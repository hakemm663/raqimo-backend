-- Proves the guarantees added by 20261001000100_production_hardening.sql.
-- Runs as the real `anon` / `authenticated` roles (never as a superuser, which
-- would bypass row level security and prove nothing). Everything rolls back.
\set ON_ERROR_STOP on

grant usage on schema public to anon, authenticated;
grant all on all tables in schema public to authenticated;
grant all on all sequences in schema public to authenticated;

insert into auth.users (id, email) values
  ('31111111-1111-1111-1111-111111111111', 'owner@example.com'),
  ('32222222-2222-2222-2222-222222222222', 'other@example.com')
on conflict do nothing;

begin;

-- ── Fixtures (as the owner) ───────────────────────────────────────────
set local "request.jwt.claim.sub" = '31111111-1111-1111-1111-111111111111';
set local role authenticated;

insert into public.businesses (id, owner_id, name, default_vat_rate)
values ('a0000000-0000-0000-0000-000000000001', '31111111-1111-1111-1111-111111111111', 'Owner Co', 14);
insert into public.customers (id, business_id, code, name)
values ('c0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'C-1', 'Mona');

-- 1000 + 14% = 1140
insert into public.invoices (id, business_id, customer_id, status, vat_rate, due_date)
values ('d0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001',
        'c0000000-0000-0000-0000-000000000001', 'sent', 14, current_date + 10);
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position)
values ('d0000000-0000-0000-0000-000000000001', 'Design work', 1, 1000, 0);

reset role;
-- The other tenant
set local "request.jwt.claim.sub" = '32222222-2222-2222-2222-222222222222';
set local role authenticated;
insert into public.businesses (id, owner_id, name)
values ('b0000000-0000-0000-0000-000000000002', '32222222-2222-2222-2222-222222222222', 'Other Co');
insert into public.customers (id, business_id, code, name)
values ('c0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000002', 'C-9', 'Secret Client');
reset role;

-- ── Anonymous callers ────────────────────────────────────────────────
\echo '--- anon cannot reach internal helpers'
set local role anon;
do $$
begin
  begin
    perform public.find_or_create_product('a0000000-0000-0000-0000-000000000001', 'Injected', null, 1, null);
    raise exception 'FAIL anon created a product in another business';
  exception when insufficient_privilege then null; end;
  begin
    perform public.next_invoice_number('a0000000-0000-0000-0000-000000000001');
    raise exception 'FAIL anon burned an invoice number';
  exception when insufficient_privilege then null; end;
  begin
    perform public.create_account_deletion_request('owner@example.com', 'x', null, null);
    raise exception 'FAIL anon could start (and enumerate) an account deletion';
  exception when insufficient_privilege then null; end;
  begin
    perform public.recalc_invoice('d0000000-0000-0000-0000-000000000001');
    raise exception 'FAIL anon could run recalc_invoice';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS  internal SECURITY DEFINER helpers are closed to anon';
end $$;

reset role;

do $$
declare j jsonb; tok text; r1 jsonb; r2 jsonb; r3 jsonb; r4 jsonb;
begin
  select public_share_token into tok from public.invoices where id = 'd0000000-0000-0000-0000-000000000001';
  execute 'set local role anon';
  j := public.public_invoice(tok);
  if j is null then raise exception 'FAIL public invoice not visible'; end if;
  if j ? 'business_id' then raise exception 'FAIL public invoice leaks business_id'; end if;
  if (j->>'balance_due')::numeric <> 1140 then raise exception 'FAIL balance_due %', j->>'balance_due'; end if;
  r1 := public.log_invoice_event(tok, 'viewed', 'web', null, '10.0.0.1', 'test');
  r2 := public.log_invoice_event(tok, 'viewed', 'web', null, '10.0.0.1', 'test');
  r3 := public.log_invoice_event(tok, 'viewed', 'web', null, '10.0.0.2', 'test');
  -- The owner previewing their own link (verified caller id) is never logged.
  r4 := public.log_invoice_event(tok, 'viewed', 'web', null, '10.0.0.3', 'test',
                                 '31111111-1111-1111-1111-111111111111');
  execute 'reset role';
  if not (r1->>'logged')::boolean or not (r1->>'notify')::boolean then raise exception 'FAIL first view not logged/notified: %', r1; end if;
  if (r1->>'view_count')::int <> 1 then raise exception 'FAIL first view_count %', r1; end if;
  -- Same visitor (IP) within 30 min → no new row, view_count bumped on the existing one.
  if (r2->>'logged')::boolean then raise exception 'FAIL same visitor refresh logged twice'; end if;
  if not (r2->>'deduped')::boolean or (r2->>'view_count')::int <> 2 then raise exception 'FAIL dedup view_count: %', r2; end if;
  if not (r3->>'logged')::boolean or (r3->>'notify')::boolean then raise exception 'FAIL second visitor: %', r3; end if;
  if (r4->>'logged')::boolean or not (r4->>'owner_preview')::boolean then raise exception 'FAIL owner preview was logged: %', r4; end if;
  raise notice 'PASS  public link hides ids, dedups per viewer (view_count), never logs the owner';
end $$;

-- ── Billing cannot be self-served ─────────────────────────────────────
\echo '--- an owner cannot grant themselves a paid plan'
set local "request.jwt.claim.sub" = '31111111-1111-1111-1111-111111111111';
set local role authenticated;
do $$
declare n int;
begin
  begin
    insert into public.subscriptions (business_id, plan, status, provider)
    values ('a0000000-0000-0000-0000-000000000001', 'business', 'active', 'paymob');
    raise exception 'FAIL owner inserted a paid subscription';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS  subscriptions are read-only to users';
end $$;

-- ── Invoice lifecycle ─────────────────────────────────────────────────
\echo '--- invoice money and status are database-owned'
do $$
declare r record;
begin
  update public.invoices set total = 1, amount_paid = 1140, invoice_number = 'HACK'
   where id = 'd0000000-0000-0000-0000-000000000001';
  select * into r from public.invoices where id = 'd0000000-0000-0000-0000-000000000001';
  if r.total <> 1140 or r.amount_paid <> 0 or r.invoice_number = 'HACK' then
    raise exception 'FAIL derived columns were writable: total % paid % number %', r.total, r.amount_paid, r.invoice_number;
  end if;
  begin
    update public.invoices set status = 'paid' where id = 'd0000000-0000-0000-0000-000000000001';
    raise exception 'FAIL status set to paid without a payment';
  exception when raise_exception then null; end;
  raise notice 'PASS  totals, number and status cannot be written by a client';
end $$;

\echo '--- a customer from another business cannot be attached'
do $$
begin
  begin
    insert into public.invoices (business_id, customer_id, status)
    values ('a0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002', 'sent');
    raise exception 'FAIL invoice linked to another tenant''s customer';
  exception when raise_exception then null; end;
  raise notice 'PASS  cross-tenant customer reference rejected';
end $$;

\echo '--- payments: currency, overpayment, then lock'
do $$
declare r record; p record;
begin
  insert into public.payments (business_id, invoice_id, amount, currency, method)
  values ('a0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 400, 'USD', 'cash')
  returning * into p;
  if p.currency <> 'EGP' then raise exception 'FAIL payment currency not forced to invoice currency: %', p.currency; end if;
  select * into r from public.invoices where id = 'd0000000-0000-0000-0000-000000000001';
  if r.status <> 'partial' or r.amount_paid <> 400 then raise exception 'FAIL partial: % %', r.status, r.amount_paid; end if;

  begin
    insert into public.payments (business_id, invoice_id, amount, method)
    values ('a0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 741, 'cash');
    raise exception 'FAIL overpayment accepted';
  exception when raise_exception then null; end;

  begin
    update public.invoice_items set unit_price = 1 where invoice_id = 'd0000000-0000-0000-0000-000000000001';
    raise exception 'FAIL items edited after a payment';
  exception when raise_exception then null; end;

  begin
    update public.invoices set status = 'void' where id = 'd0000000-0000-0000-0000-000000000001';
    raise exception 'FAIL voided an invoice that has payments';
  exception when raise_exception then null; end;

  insert into public.payments (business_id, invoice_id, amount, method)
  values ('a0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 740, 'cash');
  select * into r from public.invoices where id = 'd0000000-0000-0000-0000-000000000001';
  if r.status <> 'paid' or r.paid_at is null then raise exception 'FAIL paid: % %', r.status, r.paid_at; end if;
  raise notice 'PASS  payment rules (currency, overpayment, item lock, no void with payments)';
end $$;

\echo '--- void is final'
do $$
declare v_id uuid;
begin
  insert into public.invoices (business_id, status) values ('a0000000-0000-0000-0000-000000000001', 'draft')
  returning id into v_id;
  insert into public.invoice_items (invoice_id, description, quantity, unit_price, position) values (v_id, 'Draft line', 1, 50, 0);
  update public.invoices set status = 'void' where id = v_id;
  begin
    update public.invoices set status = 'sent' where id = v_id;
    raise exception 'FAIL a void invoice was revived';
  exception when raise_exception then null; end;
  begin
    insert into public.payments (business_id, invoice_id, amount, method)
    values ('a0000000-0000-0000-0000-000000000001', v_id, 10, 'cash');
    raise exception 'FAIL payment on a void invoice';
  exception when raise_exception then null; end;
  raise notice 'PASS  void invoices are immutable and take no payments';
end $$;

\echo '--- starter plan: 50 invoices per monthly window'
-- New businesses start on the unlimited trial (plans V2), so put A on Starter.
reset role;
delete from public.subscriptions where business_id = 'a0000000-0000-0000-0000-000000000001';
insert into public.subscriptions (business_id, plan, status, provider, current_period_end)
values ('a0000000-0000-0000-0000-000000000001', 'starter', 'active', 'paymob', now() + interval '30 days');
set local "request.jwt.claim.sub" = '31111111-1111-1111-1111-111111111111';
set local role authenticated;
do $$
declare i int; q jsonb;
begin
  q := public.invoice_quota('a0000000-0000-0000-0000-000000000001');
  for i in 1..(q->>'remaining')::int loop
    insert into public.invoices (business_id, status) values ('a0000000-0000-0000-0000-000000000001', 'draft');
  end loop;
  begin
    insert into public.invoices (business_id, status) values ('a0000000-0000-0000-0000-000000000001', 'draft');
    raise exception 'FAIL starter plan allowed a 51st invoice';
  exception when raise_exception then null; end;
  q := public.invoice_quota('a0000000-0000-0000-0000-000000000001');
  if q->>'plan' <> 'starter' or (q->>'used')::int <> 50 or (q->>'remaining')::int <> 0 then raise exception 'FAIL quota %', q; end if;
  raise notice 'PASS  starter-plan limit (50) enforced by the database';
end $$;

\echo '--- atomic create: a bad item leaves no half-saved invoice'
do $$
declare n_before int; n_after int; v uuid;
begin
  -- quota is exhausted above, so test the atomicity on the other tenant
  perform set_config('request.jwt.claim.sub', '32222222-2222-2222-2222-222222222222', true);
  select count(*) into n_before from public.invoices where business_id = 'b0000000-0000-0000-0000-000000000002';
  begin
    perform public.api_create_invoice('b0000000-0000-0000-0000-000000000002', '{"status":"sent"}'::jsonb,
      '[{"description":"ok","quantity":1,"unit_price":10},{"description":"bad","quantity":-1,"unit_price":10}]'::jsonb);
    raise exception 'FAIL invalid item accepted';
  exception when check_violation or raise_exception then null; end;
  select count(*) into n_after from public.invoices where business_id = 'b0000000-0000-0000-0000-000000000002';
  if n_after <> n_before then raise exception 'FAIL half-saved invoice left behind'; end if;
  v := public.api_create_invoice('b0000000-0000-0000-0000-000000000002', '{"status":"sent","vat_rate":0}'::jsonb,
      '[{"description":"Logo","quantity":2,"unit_price":150}]'::jsonb);
  if (select total from public.invoices where id = v) <> 300 then raise exception 'FAIL api_create_invoice total'; end if;
  perform set_config('request.jwt.claim.sub', '31111111-1111-1111-1111-111111111111', true);
  raise notice 'PASS  invoice create is atomic and fully derived';
end $$;

reset role;

-- ── Analytics definitions ─────────────────────────────────────────────
\echo '--- analytics: real money in, void payments excluded, rate <= 100'
-- Historic data shape seen in production: a paid invoice later voided by an
-- older version of the app (service role path, guard not applied).
set local "request.jwt.claim.sub" = '';
do $$
declare v_id uuid; k jsonb;
begin
  insert into public.invoices (id, business_id, status, vat_rate)
  values ('d0000000-0000-0000-0000-0000000000ff', 'a0000000-0000-0000-0000-000000000001', 'sent', 0);
  insert into public.invoice_items (invoice_id, description, quantity, unit_price, position)
  values ('d0000000-0000-0000-0000-0000000000ff', 'Old job', 1, 5000, 0);
  insert into public.payments (business_id, invoice_id, amount, method)
  values ('a0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-0000000000ff', 5000, 'cash');
  update public.invoices set status = 'void' where id = 'd0000000-0000-0000-0000-0000000000ff';
  insert into public.expenses (business_id, category, amount, spent_at)
  values ('a0000000-0000-0000-0000-000000000001', 'rent', 300, public.business_today());

  perform set_config('request.jwt.claim.sub', '31111111-1111-1111-1111-111111111111', true);
  execute 'set local role authenticated';
  k := public.home_kpis('a0000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today());
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', true);
  -- invoiced = 1140 (the sent→paid invoice; drafts and voids excluded)
  -- collected = 400 + 740 (the 5000 on the void invoice is not income)
  if (k->>'invoiced')::numeric <> 1140 then raise exception 'FAIL invoiced %', k; end if;
  if (k->>'collected')::numeric <> 1140 then raise exception 'FAIL collected %', k; end if;
  if (k->>'net_cash')::numeric <> 840 then raise exception 'FAIL net_cash %', k; end if;
  if (k->>'collection_rate')::numeric > 100 then raise exception 'FAIL rate %', k; end if;
  -- transitional aliases must mirror the canonical values
  if (k->>'revenue')::numeric <> 1140 or (k->>'net_profit')::numeric <> 840 then raise exception 'FAIL aliases %', k; end if;
  raise notice 'PASS  analytics use one consistent, bounded definition (contract E)';
end $$;

\echo '--- void invoices carry a zero balance; payment rows are kept (defect #6)'
do $$
declare v_paid numeric; v_pays int;
begin
  -- Invoice ...00ff above is void with a surviving 5000 payment (historic shape).
  -- Apply the same reconciliation as 20261001000500_void_invoice_repair.
  perform set_config('raqimo.internal', 'on', true);
  update public.invoices set amount_paid = 0, paid_at = null
   where status = 'void' and (amount_paid <> 0 or paid_at is not null);
  perform set_config('raqimo.internal', 'off', true);
  select amount_paid into v_paid from public.invoices where id = 'd0000000-0000-0000-0000-0000000000ff';
  select count(*) into v_pays from public.payments where invoice_id = 'd0000000-0000-0000-0000-0000000000ff';
  if v_paid <> 0 then raise exception 'FAIL void invoice still shows amount_paid %', v_paid; end if;
  if v_pays <> 1 then raise exception 'FAIL payment row was deleted (count %)', v_pays; end if;
  -- Idempotent: a second run changes nothing.
  perform set_config('raqimo.internal', 'on', true);
  update public.invoices set amount_paid = 0, paid_at = null
   where status = 'void' and (amount_paid <> 0 or paid_at is not null);
  perform set_config('raqimo.internal', 'off', true);
  raise notice 'PASS  void invoices repaired to zero balance, payments retained';
end $$;

\echo '--- overdue sweep'
do $$
declare n int;
begin
  insert into public.invoices (id, business_id, status, vat_rate, due_date)
  values ('d0000000-0000-0000-0000-0000000000ee', 'a0000000-0000-0000-0000-000000000001', 'sent', 0, current_date - 3);
  insert into public.invoice_items (invoice_id, description, quantity, unit_price, position)
  values ('d0000000-0000-0000-0000-0000000000ee', 'Late job', 1, 100, 0);
  -- recalc already marks it overdue on insert; force it back to test the sweep
  perform set_config('raqimo.internal', 'on', true);
  update public.invoices set status = 'sent' where id = 'd0000000-0000-0000-0000-0000000000ee';
  perform set_config('raqimo.internal', 'off', true);
  select count(*) into n from public.mark_overdue_invoices() where invoice_id = 'd0000000-0000-0000-0000-0000000000ee';
  if n <> 1 then raise exception 'FAIL overdue sweep did not flip the invoice'; end if;
  raise notice 'PASS  overdue sweep flips past-due open invoices';
end $$;

\echo '--- account deletion removes a business that has invoices and payments'
insert into auth.users (id, email) values ('41111111-1111-1111-1111-111111111111', 'leaving@example.com') on conflict do nothing;
set local "request.jwt.claim.sub" = '41111111-1111-1111-1111-111111111111';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('a4000000-0000-0000-0000-000000000001', '41111111-1111-1111-1111-111111111111', 'Leaving Co');
insert into public.invoices (id, business_id, status, vat_rate) values ('d4000000-0000-0000-0000-000000000001', 'a4000000-0000-0000-0000-000000000001', 'sent', 0);
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position) values ('d4000000-0000-0000-0000-000000000001', 'x', 1, 100, 0);
insert into public.payments (business_id, invoice_id, amount, method) values ('a4000000-0000-0000-0000-000000000001', 'd4000000-0000-0000-0000-000000000001', 50, 'cash');
insert into public.expenses (business_id, category, amount) values ('a4000000-0000-0000-0000-000000000001', 'other', 10);
select public.delete_own_account();
reset role;
do $$
begin
  if exists (select 1 from public.businesses where id = 'a4000000-0000-0000-0000-000000000001')
     or exists (select 1 from public.invoices where business_id = 'a4000000-0000-0000-0000-000000000001') then
    raise exception 'FAIL account deletion left business data behind';
  end if;
  raise notice 'PASS  self-service account deletion removes all business data';
end $$;

rollback;
\echo '  HARDENING TESTS PASSED'
