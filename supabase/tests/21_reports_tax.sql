-- Reports & Tax: profit_loss, vat_summary with input VAT, eta_readiness.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('ba000000-0000-0000-0000-000000000001', 'owner@rptax.test'),
  ('ba000000-0000-0000-0000-000000000002', 'acct@rptax.test'),
  ('ba000000-0000-0000-0000-000000000003', 'viewer@rptax.test'),
  ('ba000000-0000-0000-0000-000000000004', 'other@rptax.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = 'ba000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, default_currency)
  values ('da000000-0000-0000-0000-000000000001', 'ba000000-0000-0000-0000-000000000001', 'TaxCo', 'EGP');
reset role;
set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values
  ('da000000-0000-0000-0000-000000000001', 'ba000000-0000-0000-0000-000000000002', 'accountant'),
  ('da000000-0000-0000-0000-000000000001', 'ba000000-0000-0000-0000-000000000003', 'viewer');

-- Customer (no tax_number → not ETA-ready on that side)
insert into public.customers (id, business_id, code, name) values
  ('fa000000-0000-0000-0000-000000000001', 'da000000-0000-0000-0000-000000000001', 'C001', 'Corp A');

-- Three issued invoices this month: subtotal 1000, discount 100, vat 14% each.
-- Uses api_create_invoice(business_id, invoice_jsonb, items_jsonb) so triggers compute amounts.
set local "request.jwt.claim.sub" = 'ba000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$
declare v_id uuid;
begin
  for i in 1..3 loop
    select public.api_create_invoice(
      'da000000-0000-0000-0000-000000000001',
      jsonb_build_object(
        'customer_id',     'fa000000-0000-0000-0000-000000000001',
        'currency',        'EGP',
        'discount_amount', 100,
        'vat_rate',        14,
        'issue_date',      public.business_today()
      ),
      jsonb_build_array(
        jsonb_build_object('description','Svc','quantity',1,'unit_price',1000)
      )
    ) into v_id;
    -- Move to 'sent' so it counts in P&L.
    update public.invoices set status = 'sent' where id = v_id;
  end loop;
end $$;
reset role;
set local "request.jwt.claim.sub" = '';

-- Two expenses in biz currency with VAT.
insert into public.expenses (business_id, category, amount, currency, vat_amount, spent_at) values
  ('da000000-0000-0000-0000-000000000001', 'Utilities', 500,  'EGP', 70, public.business_today()),
  ('da000000-0000-0000-0000-000000000001', 'Rent',      1000, 'EGP', 0,  public.business_today());

-- One expense in a foreign currency (must be excluded from totals).
insert into public.expenses (business_id, category, amount, currency, spent_at) values
  ('da000000-0000-0000-0000-000000000001', 'Travel', 200, 'USD', public.business_today());

-- ─── A. profit_loss ─────────────────────────────────────────────────
do $$ declare pl jsonb; r jsonb; e jsonb; begin
  pl := public.profit_loss(
    'da000000-0000-0000-0000-000000000001',
    public.business_today() - 1,
    public.business_today()
  );
  r := pl->'revenue';
  e := pl->'expenses';

  -- gross: 3 × subtotal = 3 × (1000 − 0 discount on subtotal, computed by trigger)
  -- Each invoice: items total = 1000, discount 100 → subtotal computed by trigger
  -- trigger: subtotal = Σ line_total = 1000; vat = round((1000-100)*14/100,2) = 126; total = 1026
  -- gross (Σ subtotal) = 3 × 1000 = 3000
  -- discounts = 3 × 100 = 300
  -- net = 2700
  if (r->>'gross')::numeric <> 3000 then raise exception 'P&L gross wrong: %', r->>'gross'; end if;
  if (r->>'discounts')::numeric <> 300 then raise exception 'P&L discounts wrong: %', r->>'discounts'; end if;
  if (r->>'net')::numeric <> 2700 then raise exception 'P&L net wrong: %', r->>'net'; end if;

  -- expenses total: 500 + 1000 = 1500 (USD excluded)
  if (e->>'total')::numeric <> 1500 then raise exception 'P&L expenses wrong: %', e->>'total'; end if;
  if jsonb_array_length(e->'by_category') <> 2 then raise exception 'P&L category count wrong'; end if;

  -- operating_profit = 2700 − 1500 = 1200
  if (pl->>'operating_profit')::numeric <> 1200 then raise exception 'P&L operating_profit wrong: %', pl->>'operating_profit'; end if;
end $$;

-- ─── B. vat_summary with input VAT ──────────────────────────────────
do $$ declare vs jsonb; begin
  vs := public.vat_summary(
    'da000000-0000-0000-0000-000000000001',
    public.business_today() - 1,
    public.business_today()
  );
  -- output_vat: 3 × 126 = 378
  if (vs->>'output_vat')::numeric <> 378 then raise exception 'VAT output wrong: %', vs->>'output_vat'; end if;
  -- input_vat: 70 (only EGP expense with vat_amount > 0)
  if (vs->>'input_vat')::numeric <> 70 then raise exception 'VAT input wrong: %', vs->>'input_vat'; end if;
  -- net_vat: 378 − 70 = 308
  if (vs->>'net_vat')::numeric <> 308 then raise exception 'VAT net wrong: %', vs->>'net_vat'; end if;
end $$;

-- ─── C. eta_readiness ───────────────────────────────────────────────
do $$ declare er jsonb; begin
  -- No tax profile filled → not ready.
  er := public.eta_readiness('da000000-0000-0000-0000-000000000001');
  if (er->>'ready')::boolean then raise exception 'Should not be ready without tax profile'; end if;
  if jsonb_array_length(er->'missing_fields') = 0 then raise exception 'missing_fields should be non-empty'; end if;
end $$;

-- Fill tax profile.
set local "request.jwt.claim.sub" = '';
update public.businesses
  set eta_taxpayer_id = '123456789',
      eta_branch_id   = '0',
      eta_activity_code = '4661',
      tax_number      = '123-456-789'
where id = 'da000000-0000-0000-0000-000000000001';

do $$ declare er jsonb; begin
  er := public.eta_readiness('da000000-0000-0000-0000-000000000001');
  if not (er->>'ready')::boolean then raise exception 'Should be ready: %', er->'missing_fields'; end if;
  if jsonb_array_length(er->'missing_fields') <> 0 then raise exception 'missing_fields should be empty: %', er->'missing_fields'; end if;
  if (er->'invoice_stats'->>'total')::int < 3 then raise exception 'invoice_stats.total wrong: %', er->'invoice_stats'; end if;
  if (er->'invoice_stats'->>'with_vat')::int < 3 then raise exception 'invoice_stats.with_vat wrong: %', er->'invoice_stats'; end if;
end $$;

-- ─── D. Tenant isolation ────────────────────────────────────────────
do $$ declare pl jsonb; vs jsonb; er jsonb; begin
  set local "request.jwt.claim.sub" = 'ba000000-0000-0000-0000-000000000004';
  set local role authenticated;
  pl := public.profit_loss('da000000-0000-0000-0000-000000000001', current_date - 30, current_date);
  if (pl->'revenue'->>'invoice_count')::int <> 0 then raise exception 'profit_loss leaked to other tenant'; end if;
  vs := public.vat_summary('da000000-0000-0000-0000-000000000001', current_date - 30, current_date);
  if (vs->>'invoice_count')::int <> 0 then raise exception 'vat_summary leaked to other tenant'; end if;
  er := public.eta_readiness('da000000-0000-0000-0000-000000000001');
  if (er->>'ready')::boolean then raise exception 'eta_readiness leaked to other tenant'; end if;
end $$;

-- ─── E. Role visibility: viewer can call read-only RPCs ──────────────
set local "request.jwt.claim.sub" = 'ba000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ declare pl jsonb; begin
  pl := public.profit_loss(
    'da000000-0000-0000-0000-000000000001',
    public.business_today() - 1,
    public.business_today()
  );
  if (pl->'revenue'->>'invoice_count')::int <> 3 then raise exception 'viewer cannot read profit_loss'; end if;
end $$;
reset role;
set local "request.jwt.claim.sub" = '';

rollback;
