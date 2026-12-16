-- Returns and exchanges at the till, always against the original paid sale.
--
-- A return is a credit note: it never edits the original invoice (paid invoices
-- are locked). It puts the goods back in stock and records what the customer
-- got back, either money (refund) or credit spent on a new sale (exchange).
--
-- Money: the return's value is the returned share of the original invoice, net
-- of its discount, plus its VAT, so a return can never give back more than was
-- paid. Reports subtract returns: collected cash (income_payments), invoiced
-- revenue (home_kpis), P&L, VAT and top products.
--
-- Shifts: cash refunds come out of the cashier's expected drawer cash. Exchange
-- credit is not money, so the 'other' payment that carries it is not a sale.

-- ── tables ──────────────────────────────────────────────────────────────────
create table if not exists public.pos_returns (
  id                  uuid primary key default gen_random_uuid(),
  business_id         uuid not null references public.businesses(id) on delete cascade,
  return_number       text not null,
  order_id            uuid not null references public.orders(id) on delete cascade,
  invoice_id          uuid not null references public.invoices(id) on delete cascade,
  kind                text not null check (kind in ('refund', 'exchange')),
  currency            public.currency_code not null,
  subtotal            numeric(14,2) not null check (subtotal >= 0),
  vat_amount          numeric(14,2) not null check (vat_amount >= 0),
  total               numeric(14,2) not null check (total > 0),
  refunded            numeric(14,2) not null default 0 check (refunded >= 0),
  refund_method       public.payment_method,
  credit_applied      numeric(14,2) not null default 0 check (credit_applied >= 0),
  exchange_invoice_id uuid references public.invoices(id) on delete set null,
  credit_payment_id   uuid references public.payments(id) on delete set null,
  reason              text check (reason is null or char_length(reason) <= 300),
  created_by          uuid references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  unique (business_id, return_number)
);
create index if not exists pos_returns_order_idx on public.pos_returns (order_id);
create index if not exists pos_returns_business_idx on public.pos_returns (business_id, created_at desc);

create table if not exists public.pos_return_items (
  id            uuid primary key default gen_random_uuid(),
  return_id     uuid not null references public.pos_returns(id) on delete cascade,
  business_id   uuid not null references public.businesses(id) on delete cascade,
  order_item_id uuid references public.order_items(id) on delete set null,
  product_id    uuid references public.products(id) on delete set null,
  description   text not null,
  quantity      numeric(14,3) not null check (quantity > 0),
  unit_price    numeric(14,2) not null,
  line_total    numeric(14,2) not null
);
create index if not exists pos_return_items_return_idx on public.pos_return_items (return_id);
create index if not exists pos_return_items_item_idx on public.pos_return_items (order_item_id);

alter table public.pos_returns enable row level security;
alter table public.pos_return_items enable row level security;
drop policy if exists pos_returns_read on public.pos_returns;
create policy pos_returns_read on public.pos_returns for select to authenticated
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']) or created_by = auth.uid());
drop policy if exists pos_return_items_read on public.pos_return_items;
create policy pos_return_items_read on public.pos_return_items for select to authenticated
  using (exists (select 1 from public.pos_returns r where r.id = return_id));
-- Written only through the functions below.
revoke insert, update, delete on public.pos_returns, public.pos_return_items from anon, authenticated;

alter table public.pos_shifts add column if not exists cash_refunds numeric(14,2);

-- ── lookup: what can still be returned from a sale ──────────────────────────
create or replace function public.pos_return_lookup(p_business uuid, p_code text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_code text := upper(trim(coalesce(p_code, ''))); o record; i record; v_cust text;
begin
  if not public.has_business_role(p_business, array['owner','admin','sales','staff']) then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
  if v_code = '' then return null; end if;
  select ord.* into o from public.orders ord
    left join public.invoices inv on inv.id = ord.invoice_id
   where ord.business_id = p_business
     and (upper(ord.order_number) = v_code or upper(inv.invoice_number) = v_code)
   limit 1;
  if o.id is null then return null; end if;
  select * into i from public.invoices where id = o.invoice_id;
  select coalesce(nullif(name, ''), phone) into v_cust from public.customers where id = o.customer_id;
  return jsonb_build_object(
    'orderId', o.id, 'orderNumber', o.order_number,
    'invoiceNumber', i.invoice_number, 'invoiceStatus', i.status,
    'issuedAt', coalesce(i.issued_at, i.created_at, o.created_at),
    'customer', v_cust,
    'currency', coalesce(i.currency::text, o.currency_code),
    'vatRate', coalesce(i.vat_rate, 0),
    'total', coalesce(i.total, o.total),
    'returnedTotal', coalesce((select sum(total) from public.pos_returns where order_id = o.id), 0),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'orderItemId', it.id, 'productId', it.product_id, 'description', it.description,
               'quantity', it.quantity, 'unitPrice', it.unit_price,
               'returned', coalesce((select sum(ri.quantity) from public.pos_return_items ri where ri.order_item_id = it.id), 0))
             order by it.id)
        from public.order_items it where it.order_id = o.id), '[]'::jsonb)
  );
end $$;

-- ── the return itself (internal) ────────────────────────────────────────────
create or replace function public.pos_return_make(p_order_id uuid, p_lines jsonb, p_kind text, p_reason text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  o record; i record; l record; v_lines jsonb; v_id uuid; v_no text; v_year text; v_n int;
  v_base numeric := 0; v_net numeric; v_vat numeric; v_total numeric; v_left numeric; v_ratio numeric;
begin
  select * into o from public.orders where id = p_order_id for update;
  if o.id is null or not public.has_business_role(o.business_id, array['owner','admin','sales','staff']) then
    raise exception 'Sale not found.' using errcode = 'P0001', hint = 'order_not_found';
  end if;
  select * into i from public.invoices where id = o.invoice_id for update;
  if i.id is null or i.status <> 'paid' then
    raise exception 'Only a fully paid sale can be returned.' using errcode = 'P0001', hint = 'return_not_paid';
  end if;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Choose what the customer is returning.' using errcode = 'P0001', hint = 'return_qty_invalid';
  end if;

  -- One row per order line the customer brings back.
  select jsonb_agg(jsonb_build_object('order_item_id', k, 'qty', q)) into v_lines
    from (select x->>'orderItemId' as k, sum((x->>'quantity')::numeric) as q
            from jsonb_array_elements(p_lines) x group by 1) g;
  if exists (select 1 from jsonb_to_recordset(v_lines) as r(order_item_id uuid, qty numeric) where r.qty is null or r.qty <= 0 or r.order_item_id is null) then
    raise exception 'Choose what the customer is returning.' using errcode = 'P0001', hint = 'return_qty_invalid';
  end if;
  for l in
    select r.order_item_id, r.qty, it.id as item_id, it.quantity,
           coalesce((select sum(ri.quantity) from public.pos_return_items ri where ri.order_item_id = it.id), 0) as returned
      from jsonb_to_recordset(v_lines) as r(order_item_id uuid, qty numeric)
      left join public.order_items it on it.id = r.order_item_id and it.order_id = o.id
  loop
    if l.item_id is null or l.qty > l.quantity - l.returned then
      raise exception 'You can only return what was sold and not returned yet.' using errcode = 'P0001', hint = 'return_qty_invalid';
    end if;
  end loop;

  select coalesce(sum(r.qty * it.unit_price), 0) into v_base
    from jsonb_to_recordset(v_lines) as r(order_item_id uuid, qty numeric) join public.order_items it on it.id = r.order_item_id;
  v_ratio := case when i.subtotal > 0 then least(1, v_base / i.subtotal) else 0 end;
  v_net := round((i.subtotal - i.discount_amount) * v_ratio, 2);
  v_vat := round(i.vat_amount * v_ratio, 2);
  v_total := v_net + v_vat;
  v_left := i.total - coalesce((select sum(total) from public.pos_returns where invoice_id = i.id), 0);
  if v_total > v_left then v_total := greatest(v_left, 0); v_net := greatest(v_total - v_vat, 0); end if;
  if v_total <= 0 then
    raise exception 'This sale has already been fully returned.' using errcode = 'P0001', hint = 'return_qty_invalid';
  end if;

  perform pg_advisory_xact_lock(hashtext('pos_return:' || o.business_id::text));
  v_year := to_char(public.business_today(), 'YYYY');
  select count(*) + 1 into v_n from public.pos_returns
   where business_id = o.business_id and return_number like 'RET-' || v_year || '-%';
  v_no := 'RET-' || v_year || '-' || lpad(v_n::text, 4, '0');

  insert into public.pos_returns (business_id, return_number, order_id, invoice_id, kind, currency,
                                  subtotal, vat_amount, total, reason, created_by)
  values (o.business_id, v_no, o.id, i.id, p_kind, i.currency, v_net, v_vat, v_total,
          nullif(left(trim(coalesce(p_reason, '')), 300), ''), auth.uid())
  returning id into v_id;

  insert into public.pos_return_items (return_id, business_id, order_item_id, product_id, description, quantity, unit_price, line_total)
  select v_id, o.business_id, it.id, it.product_id, it.description, r.qty, it.unit_price, round(r.qty * it.unit_price, 2)
    from jsonb_to_recordset(v_lines) as r(order_item_id uuid, qty numeric) join public.order_items it on it.id = r.order_item_id;

  insert into public.stock_movements (business_id, product_id, qty_change, reason, order_id, note, created_by)
  select o.business_id, it.product_id, r.qty, 'return', o.id, v_no, auth.uid()
    from jsonb_to_recordset(v_lines) as r(order_item_id uuid, qty numeric)
    join public.order_items it on it.id = r.order_item_id
    join public.products p on p.id = it.product_id and p.business_id = o.business_id and p.track_stock;

  return v_id;
end $$;
revoke all on function public.pos_return_make(uuid, jsonb, text, text) from public, anon, authenticated;

create or replace function public.pos_return_json(p_return_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', r.id, 'returnNumber', r.return_number, 'kind', r.kind, 'createdAt', r.created_at,
    'orderNumber', o.order_number, 'invoiceNumber', i.invoice_number,
    'business', jsonb_build_object(
      'name', coalesce(nullif(b.business_name, ''), b.name), 'nameAr', coalesce(nullif(b.business_name_ar, ''), b.name_ar),
      'address', b.address, 'phone', b.phone, 'taxNumber', b.tax_number, 'commercialRegister', b.commercial_register),
    'currency', r.currency, 'vatRate', i.vat_rate,
    'subtotal', r.subtotal, 'vatAmount', r.vat_amount, 'total', r.total,
    'refunded', r.refunded, 'refundMethod', r.refund_method, 'creditApplied', r.credit_applied,
    'reason', r.reason,
    'cashier', (select coalesce(nullif(m.display_name, ''), nullif(pr.full_name, ''))
                  from public.business_members m left join public.profiles pr on pr.id = m.user_id
                 where m.business_id = r.business_id and m.user_id = r.created_by),
    'items', coalesce((select jsonb_agg(jsonb_build_object('description', ri.description, 'quantity', ri.quantity,
                                                           'unitPrice', ri.unit_price, 'lineTotal', ri.line_total) order by ri.description)
                         from public.pos_return_items ri where ri.return_id = r.id), '[]'::jsonb)
  )
  from public.pos_returns r
  join public.orders o on o.id = r.order_id
  join public.invoices i on i.id = r.invoice_id
  join public.businesses b on b.id = r.business_id
  where r.id = p_return_id;
$$;
revoke all on function public.pos_return_json(uuid) from public, anon, authenticated;

create or replace function public.pos_return_alert(p_return_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare r record; v_name text;
begin
  select pr.*, i.invoice_number into r from public.pos_returns pr join public.invoices i on i.id = pr.invoice_id where pr.id = p_return_id;
  if r.refunded <= 0 then return; end if;
  select coalesce(nullif(m.display_name, ''), nullif(p.full_name, ''), 'A cashier') into v_name
    from public.business_members m left join public.profiles p on p.id = m.user_id
   where m.business_id = r.business_id and m.user_id = r.created_by;
  perform public.os_alert_managers(r.business_id, 'pos_return',
    'Refund given', 'تم رد مبلغ',
    v_name || ' refunded ' || r.refunded::text || ' ' || r.currency::text || ' on ' || coalesce(r.invoice_number, '') || ' (' || r.return_number || ').',
    v_name || ' رد ' || r.refunded::text || ' ' || r.currency::text || ' على ' || coalesce(r.invoice_number, '') || ' (' || r.return_number || ').',
    jsonb_build_object('route', 'ops-orders', 'return_id', r.id));
end $$;
revoke all on function public.pos_return_alert(uuid) from public, anon, authenticated;

-- ── refund ──────────────────────────────────────────────────────────────────
create or replace function public.pos_return(p_order_id uuid, p_lines jsonb, p_method text default 'cash', p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  if coalesce(p_method, '') not in ('cash','card','instapay','mobile_wallet','bank_transfer','other') then
    raise exception 'Choose how the money goes back.' using errcode = 'P0001', hint = 'return_method_invalid';
  end if;
  v := public.pos_return_make(p_order_id, p_lines, 'refund', p_reason);
  update public.pos_returns set refunded = total, refund_method = p_method::public.payment_method where id = v;
  perform public.pos_return_alert(v);
  return public.pos_return_json(v);
end $$;

-- ── exchange: return + new sale, paid first with the return's credit ────────
create or replace function public.pos_exchange(p_return_order uuid, p_lines jsonb, p_reason text,
                                               p_new_order uuid, p_method text default 'cash')
returns jsonb language plpgsql security definer set search_path = public as $$
declare v uuid; r record; n record; v_inv uuid; v_total numeric; v_applied numeric; v_due numeric; v_back numeric; v_pay uuid;
begin
  if coalesce(p_method, '') not in ('cash','card','instapay','mobile_wallet','bank_transfer','other') then
    raise exception 'Choose how the difference is paid.' using errcode = 'P0001', hint = 'return_method_invalid';
  end if;
  select * into n from public.orders where id = p_new_order;
  if n.id is null or n.business_id is distinct from (select business_id from public.orders where id = p_return_order) then
    raise exception 'Sale not found.' using errcode = 'P0001', hint = 'order_not_found';
  end if;
  v := public.pos_return_make(p_return_order, p_lines, 'exchange', p_reason);
  select * into r from public.pos_returns where id = v;

  v_inv := public.order_checkout(p_new_order, 'sent', p_method, null);
  select total into v_total from public.invoices where id = v_inv;
  v_applied := least(r.total, v_total);
  v_due := round(v_total - v_applied, 2);
  v_back := round(r.total - v_applied, 2);

  if v_applied > 0 then
    insert into public.payments (business_id, invoice_id, amount, currency, method, reference, paid_at, created_by)
    values (r.business_id, v_inv, v_applied, r.currency, 'other', r.return_number, now(), auth.uid())
    returning id into v_pay;
  end if;
  if v_due > 0 then
    insert into public.payments (business_id, invoice_id, amount, currency, method, reference, paid_at, created_by)
    values (r.business_id, v_inv, v_due, r.currency, p_method::public.payment_method, n.order_number, now(), auth.uid());
  end if;

  update public.pos_returns set
    credit_applied = v_applied, exchange_invoice_id = v_inv, credit_payment_id = v_pay,
    refunded = v_back, refund_method = case when v_back > 0 then p_method::public.payment_method end
  where id = v;
  if n.channel = 'pos' then
    update public.orders set status = 'delivered' where id = p_new_order and status in ('confirmed','fulfilling','ready');
  end if;
  perform public.pos_return_alert(v);

  return jsonb_build_object('return', public.pos_return_json(v), 'invoiceId', v_inv, 'total', v_total,
                            'creditApplied', v_applied, 'due', v_due, 'refund', v_back);
end $$;

revoke all on function public.pos_return_lookup(uuid, text) from public, anon;
revoke all on function public.pos_return(uuid, jsonb, text, text) from public, anon;
revoke all on function public.pos_exchange(uuid, jsonb, text, uuid, text) from public, anon;
grant execute on function public.pos_return_lookup(uuid, text) to authenticated, service_role;
grant execute on function public.pos_return(uuid, jsonb, text, text) to authenticated, service_role;
grant execute on function public.pos_exchange(uuid, jsonb, text, uuid, text) to authenticated, service_role;

-- ── shifts count refunds and ignore exchange credit ─────────────────────────
create or replace function public.pos_shift_totals(p_shift_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  with s as (select * from public.pos_shifts where id = p_shift_id),
  p as (
    select pay.method::text as method, pay.amount
      from public.payments pay
      join public.invoices i on i.id = pay.invoice_id and i.status <> 'void'
      join s on pay.business_id = s.business_id and pay.created_by = s.opened_by
     where pay.paid_at >= s.opened_at and (s.closed_at is null or pay.paid_at <= s.closed_at)
       and not exists (select 1 from public.pos_returns r where r.credit_payment_id = pay.id)
  ),
  rf as (
    select r.refund_method::text as method, r.refunded as amount
      from public.pos_returns r
      join s on r.business_id = s.business_id and r.created_by = s.opened_by
     where r.created_at >= s.opened_at and (s.closed_at is null or r.created_at <= s.closed_at)
       and r.refunded > 0
  )
  select jsonb_build_object(
    'cashSales',    coalesce((select sum(amount) from p where method = 'cash'), 0),
    'otherSales',   coalesce((select sum(amount) from p where method <> 'cash'), 0),
    'salesCount',   (select count(*) from p),
    'byMethod',     coalesce((select jsonb_object_agg(method, total) from (select method, sum(amount) total from p group by method) m), '{}'::jsonb),
    'cashRefunds',  coalesce((select sum(amount) from rf where method = 'cash'), 0),
    'otherRefunds', coalesce((select sum(amount) from rf where method <> 'cash'), 0),
    'returnsCount', (select count(*) from public.pos_returns r join s on r.business_id = s.business_id and r.created_by = s.opened_by
                      where r.created_at >= s.opened_at and (s.closed_at is null or r.created_at <= s.closed_at))
  );
$$;
revoke all on function public.pos_shift_totals(uuid) from public, anon, authenticated;

create or replace function public.pos_shift_json(p_shift_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', s.id, 'openedAt', s.opened_at, 'openingCash', s.opening_cash, 'closedAt', s.closed_at,
    'cashier', coalesce(nullif(m.display_name, ''), nullif(pr.full_name, '')),
    'countedCash', s.counted_cash, 'difference', s.difference, 'notes', s.notes
  ) || t || jsonb_build_object('expectedCash',
       round(s.opening_cash + (t->>'cashSales')::numeric - (t->>'cashRefunds')::numeric, 2))
  from public.pos_shifts s
  cross join lateral (select public.pos_shift_totals(s.id) t) tt
  left join public.business_members m on m.business_id = s.business_id and m.user_id = s.opened_by
  left join public.profiles pr on pr.id = s.opened_by
  where s.id = p_shift_id;
$$;
revoke all on function public.pos_shift_json(uuid) from public, anon, authenticated;

create or replace function public.pos_shift_close(p_business uuid, p_counted numeric, p_notes text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare s record; t jsonb; v_expected numeric; v_diff numeric; v_name text;
begin
  if not public.has_business_role(p_business, array['owner','admin','sales','staff']) then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
  if p_counted is null or p_counted < 0 or p_counted > 10000000 then
    raise exception 'Enter the cash you counted (0 or more).' using errcode = 'P0001', hint = 'shift_count_invalid';
  end if;
  select * into s from public.pos_shifts where business_id = p_business and opened_by = auth.uid() and closed_at is null for update;
  if s.id is null then
    raise exception 'There is no open shift to close.' using errcode = 'P0001', hint = 'shift_not_open';
  end if;
  t := public.pos_shift_totals(s.id);
  v_expected := round(s.opening_cash + (t->>'cashSales')::numeric - (t->>'cashRefunds')::numeric, 2);
  v_diff := round(p_counted - v_expected, 2);
  update public.pos_shifts set
    closed_at = now(), closed_by = auth.uid(),
    cash_sales = (t->>'cashSales')::numeric, other_sales = (t->>'otherSales')::numeric, sales_count = (t->>'salesCount')::int,
    cash_refunds = (t->>'cashRefunds')::numeric,
    expected_cash = v_expected, counted_cash = round(p_counted, 2), difference = v_diff,
    notes = nullif(left(trim(coalesce(p_notes, '')), 500), '')
  where id = s.id;
  if abs(v_diff) >= 1 then
    select coalesce(nullif(m.display_name, ''), nullif(pr.full_name, ''), 'A cashier') into v_name
      from public.business_members m left join public.profiles pr on pr.id = m.user_id
     where m.business_id = p_business and m.user_id = auth.uid();
    perform public.os_alert_managers(p_business, 'shift_difference',
      case when v_diff < 0 then 'Cash drawer short' else 'Cash drawer over' end,
      case when v_diff < 0 then 'عجز في درج النقدية' else 'زيادة في درج النقدية' end,
      v_name || ' closed the shift ' || abs(v_diff)::text || (case when v_diff < 0 then ' short' else ' over' end) || ' (expected ' || v_expected::text || ', counted ' || round(p_counted, 2)::text || ').',
      v_name || ' أغلق الوردية ب' || (case when v_diff < 0 then 'عجز ' else 'زيادة ' end) || abs(v_diff)::text || ' (المتوقع ' || v_expected::text || '، المعدود ' || round(p_counted, 2)::text || ').',
      jsonb_build_object('route', 'pos', 'shift_id', s.id));
  end if;
  return public.pos_shift_json(s.id);
end $$;

-- ── reports subtract returns ────────────────────────────────────────────────
-- Money in: a return gives back its full value (as cash or as exchange credit
-- that paid a new invoice), so it is a negative row on the day it happened.
create or replace function public.income_payments(p_business_id uuid, p_from date, p_to date)
returns table(paid_on date, amount numeric) language sql stable set search_path = public as $$
  select (p.paid_at at time zone 'Africa/Cairo')::date, p.amount
    from public.payments p
    left join public.invoices i on i.id = p.invoice_id
   where p.business_id = p_business_id
     and p.currency = public.business_currency(p_business_id)
     and (p.invoice_id is null or i.status <> 'void')
     and (p.paid_at at time zone 'Africa/Cairo')::date between p_from and p_to
  union all
  select (r.created_at at time zone 'Africa/Cairo')::date, -r.total
    from public.pos_returns r
   where r.business_id = p_business_id
     and r.currency = public.business_currency(p_business_id)
     and (r.created_at at time zone 'Africa/Cairo')::date between p_from and p_to
$$;

create or replace function public.home_kpis(p_business_id uuid, p_from date, p_to date)
returns jsonb language sql stable set search_path = public as $$
  with cur as (select public.business_currency(p_business_id) as c),
  inv as (
    select i.total, i.amount_paid
      from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'paid', 'overdue')
       and i.currency = cur.c
       and i.issue_date between p_from and p_to
  ),
  ret as (
    select coalesce(sum(r.total), 0) as amt
      from public.pos_returns r, cur
     where r.business_id = p_business_id and r.currency = cur.c
       and (r.created_at at time zone 'Africa/Cairo')::date between p_from and p_to
  ),
  agg as (
    select coalesce(sum(total), 0) - (select amt from ret) as invoiced,
           coalesce(sum(least(amount_paid, total)), 0) as collectible_paid,
           count(*) as invoice_count
      from inv
  ),
  col as (select coalesce(sum(amount), 0) as collected from public.income_payments(p_business_id, p_from, p_to)),
  e as (
    select coalesce(sum(x.amount), 0) as expenses
      from public.expenses x, cur
     where x.business_id = p_business_id and x.currency = cur.c
       and x.spent_at between p_from and p_to
  ),
  other as (
    select count(*) as n from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'paid', 'overdue')
       and i.currency <> cur.c and i.issue_date between p_from and p_to
  )
  select jsonb_build_object(
    'invoiced',        agg.invoiced,
    'collected',       col.collected,
    'expenses',        e.expenses,
    'net_cash',        col.collected - e.expenses,
    'invoice_count',   agg.invoice_count,
    'collection_rate', case when agg.invoiced > 0
                            then least(100, greatest(0, round(agg.collectible_paid / agg.invoiced * 100)))
                            else null end,
    'other_currency_invoice_count', other.n,
    'revenue',         agg.invoiced,
    'net_profit',      col.collected - e.expenses
  )
  from agg, col, e, other;
$$;

create or replace function public.profit_loss(p_business_id uuid, p_from date, p_to date)
returns jsonb language sql stable set search_path = public as $$
  with
    ccy as (select public.business_currency(p_business_id) as cc),
    rev as (
      select
        coalesce(sum(subtotal),              0) as gross,
        coalesce(sum(discount_amount),       0) as discounts,
        coalesce(sum(vat_amount),            0) as vat_collected,
        count(*)                               as invoice_count
      from public.invoices
      where business_id = p_business_id
        and status in ('sent', 'partial', 'paid', 'overdue')
        and currency = (select cc from ccy)
        and issue_date between p_from and p_to
    ),
    ret as (
      select coalesce(sum(subtotal), 0) as net, coalesce(sum(vat_amount), 0) as vat
        from public.pos_returns
       where business_id = p_business_id and currency = (select cc from ccy)
         and (created_at at time zone 'Africa/Cairo')::date between p_from and p_to
    ),
    exp_cat as (
      select
        category,
        coalesce(sum(amount), 0) as amount
      from public.expenses
      where business_id = p_business_id
        and currency = (select cc from ccy)
        and spent_at between p_from and p_to
      group by category
    ),
    exp_tot as (select coalesce(sum(amount), 0) as total from exp_cat)
  select jsonb_build_object(
    'period',   jsonb_build_object('from', p_from, 'to', p_to),
    'currency', (select cc from ccy),
    'revenue', jsonb_build_object(
      'gross',         r.gross,
      'discounts',     r.discounts,
      'returns',       rt.net,
      'net',           r.gross - r.discounts - rt.net,
      'vat_collected', r.vat_collected - rt.vat,
      'invoice_count', r.invoice_count
    ),
    'expenses', jsonb_build_object(
      'total',       e.total,
      'by_category', coalesce((
        select jsonb_agg(jsonb_build_object(
          'category', ec.category,
          'amount',   ec.amount,
          'share',    case when e.total > 0
                       then round(ec.amount / e.total * 100, 1)
                       else 0 end
        ) order by ec.amount desc)
        from exp_cat ec
      ), '[]'::jsonb)
    ),
    'operating_profit', (r.gross - r.discounts - rt.net) - e.total,
    'net_cash_flow',    (r.gross - r.discounts - rt.net) - e.total
  )
  from rev r, ret rt, exp_tot e;
$$;

create or replace function public.vat_summary(p_business_id uuid,
  p_from date default (date_trunc('quarter', public.business_today()::timestamptz))::date,
  p_to date default public.business_today())
returns jsonb language sql stable set search_path = public as $$
  with
    ccy   as (select public.business_currency(p_business_id) as cc),
    sales as (
      select
        coalesce(sum(vat_amount),              0) as output_vat,
        coalesce(sum(subtotal - discount_amount), 0) as taxable_base,
        count(*) as invoice_count
      from public.invoices
      where business_id = p_business_id
        and status in ('sent', 'partial', 'paid', 'overdue')
        and currency = (select cc from ccy)
        and issue_date between p_from and p_to
    ),
    ret as (
      select coalesce(sum(subtotal), 0) as base, coalesce(sum(vat_amount), 0) as vat
        from public.pos_returns
       where business_id = p_business_id and currency = (select cc from ccy)
         and (created_at at time zone 'Africa/Cairo')::date between p_from and p_to
    ),
    buys as (
      select coalesce(sum(vat_amount), 0) as input_vat
      from public.expenses
      where business_id = p_business_id
        and currency = (select cc from ccy)
        and spent_at between p_from and p_to
    )
  select jsonb_build_object(
    'period',         jsonb_build_object('from', p_from, 'to', p_to),
    'output_vat',     s.output_vat - rt.vat,
    'input_vat',      b.input_vat,
    'net_vat',        s.output_vat - rt.vat - b.input_vat,
    'taxable_base',   s.taxable_base - rt.base,
    'returns_vat',    rt.vat,
    'invoice_count',  s.invoice_count,
    'currency',       (select cc from ccy)
  )
  from sales s, ret rt, buys b;
$$;

create or replace function public.top_products(p_business_id uuid,
  p_from date default ((current_date - interval '90 days'))::date,
  p_to date default current_date, p_limit integer default 5)
returns table(product_id uuid, name text, quantity numeric, revenue numeric, invoice_count bigint)
language sql stable set search_path = public as $$
  with lines as (
    select ii.product_id, coalesce(p.name, ii.description) as name, ii.quantity, ii.line_total, i.id as invoice_id
      from public.invoice_items ii
      join public.invoices i on i.id = ii.invoice_id
      left join public.products p on p.id = ii.product_id
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'paid', 'overdue')
       and i.currency = public.business_currency(p_business_id)
       and i.issue_date between p_from and p_to
    union all
    select ri.product_id, coalesce(p.name, ri.description), -ri.quantity, -ri.line_total, null::uuid
      from public.pos_return_items ri
      join public.pos_returns r on r.id = ri.return_id
      left join public.products p on p.id = ri.product_id
     where r.business_id = p_business_id
       and r.currency = public.business_currency(p_business_id)
       and (r.created_at at time zone 'Africa/Cairo')::date between p_from and p_to
  )
  select product_id, name, sum(quantity), sum(line_total), count(distinct invoice_id)
    from lines
   group by product_id, name
  having sum(quantity) > 0
   order by sum(line_total) desc
   limit p_limit;
$$;

-- ── notification type ───────────────────────────────────────────────────────
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type = any (array[
  'invoice_viewed','payment_received','overdue_alert','installment_due','subscription_activated','account_health','invoice_created','overdue_digest','general','order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed','deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned','followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low','team_joined','task_mention','task_comment','conversation_assigned','inbox_sla_breached','channel_error','channel_token_expiring','deals_stale','followups_overdue','invoice_recurring_created','invoice_recurring_failed','budget_warning','budget_exceeded','expense_unusual',
  'welcome','trial_day','trial_ended','proposal_accepted','proposal_rejected','proposal_expired','proposals_expiring','delivery_arriving',
  'shift_difference','pos_return'
]::text[]));
