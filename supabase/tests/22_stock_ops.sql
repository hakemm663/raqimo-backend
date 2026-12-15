-- Phase D: Stock operations — allow_negative_stock guard.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('bb000000-0000-0000-0000-000000000001', 'owner@stock.test'),
  ('bb000000-0000-0000-0000-000000000002', 'other@stock.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = 'bb000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, default_currency)
  values ('db000000-0000-0000-0000-000000000001', 'bb000000-0000-0000-0000-000000000001', 'StockCo', 'EGP');
reset role;

-- Product with track_stock = true, allow_negative_stock = false (default), qty = 5.
insert into public.products (id, business_id, name, unit_price, track_stock, stock_qty, allow_negative_stock)
  values ('fb000000-0000-0000-0000-000000000001', 'db000000-0000-0000-0000-000000000001', 'Widget', 10, true, 5, false);

-- Product with allow_negative_stock = true, qty = 2.
insert into public.products (id, business_id, name, unit_price, track_stock, stock_qty, allow_negative_stock)
  values ('fb000000-0000-0000-0000-000000000002', 'db000000-0000-0000-0000-000000000001', 'Service', 50, true, 2, true);

-- ─── 1. Normal deduction succeeds ───────────────────────────────────────────
set local "request.jwt.claim.sub" = 'bb000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.stock_movements (business_id, product_id, qty_change, reason)
  values ('db000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000001', -3, 'adjustment');

do $$
declare v_qty numeric;
begin
  select stock_qty into v_qty from public.products where id = 'fb000000-0000-0000-0000-000000000001';
  if v_qty <> 2 then
    raise exception 'Expected stock_qty=2 after deduction, got %', v_qty;
  end if;
end $$;

-- ─── 2. Over-deduction is blocked (stock_insufficient) ──────────────────────
do $$
begin
  begin
    insert into public.stock_movements (business_id, product_id, qty_change, reason)
      values ('db000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000001', -10, 'adjustment');
    raise exception 'Expected stock_insufficient but insert succeeded';
  exception when others then
    if sqlerrm not ilike '%stock%' then
      raise;
    end if;
  end;
end $$;

-- ─── 3. allow_negative_stock bypasses the guard ─────────────────────────────
insert into public.stock_movements (business_id, product_id, qty_change, reason)
  values ('db000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000002', -10, 'adjustment');

do $$
declare v_qty numeric;
begin
  select stock_qty into v_qty from public.products where id = 'fb000000-0000-0000-0000-000000000002';
  if v_qty <> -8 then
    raise exception 'Expected stock_qty=-8 (negative allowed), got %', v_qty;
  end if;
end $$;

-- ─── 4. Cross-tenant isolation: other business cannot read movements ─────────
set local "request.jwt.claim.sub" = 'bb000000-0000-0000-0000-000000000002';
do $$
declare v_cnt int;
begin
  select count(*) into v_cnt from public.stock_movements
    where business_id = 'db000000-0000-0000-0000-000000000001';
  if v_cnt <> 0 then
    raise exception 'RLS leak: other tenant sees % movements', v_cnt;
  end if;
end $$;

rollback;
