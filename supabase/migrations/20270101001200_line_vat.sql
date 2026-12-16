-- VAT per item on till and order sales.
--
-- Until now an invoice had one VAT rate (the business default at checkout)
-- and products.vat_rate was stored but never used. A pharmacy sells medicines
-- at 0% next to cosmetics at 14% in the same basket, so a sale's lines now
-- keep their own rate:
--
--   • order_checkout copies products.vat_rate onto the order line and the
--     invoice line, but only when it differs from the invoice's rate;
--     a line without one (NULL) still uses invoices.vat_rate;
--   • recalc_invoice: when any line has its own rate, VAT is the sum of each
--     line's VAT, with the invoice discount spread over lines by value; an
--     invoice whose lines all follow the invoice rate is computed exactly as
--     before. invoices.vat_mixed says the bill mixes rates (receipts then
--     print "VAT" without one percentage);
--   • returns refund each returned line's own VAT.
--
-- Manual invoices are unchanged: their lines carry no rate of their own.

-- ─── 1. Columns ───────────────────────────────────────────────────────────
alter table public.invoice_items add column if not exists vat_rate numeric(5,2)
  check (vat_rate is null or vat_rate between 0 and 100);
alter table public.order_items add column if not exists vat_rate numeric(5,2)
  check (vat_rate is null or vat_rate between 0 and 100);
alter table public.invoices add column if not exists vat_mixed boolean not null default false;

-- ─── 2. Invoice totals ────────────────────────────────────────────────────
create or replace function public.recalc_invoice(p_invoice_id uuid)
returns void language plpgsql security definer set search_path to 'public' as $function$
declare
  v_subtotal numeric(14,2);
  v_discount numeric(14,2);
  v_rate     numeric(5,2);
  v_vat      numeric(14,2);
  v_total    numeric(14,2);
  v_paid     numeric(14,2);
  v_due      date;
  v_status   public.invoice_status;
  v_business uuid;
  v_weighted numeric;
  v_mixed    boolean;
begin
  select discount_amount, vat_rate, due_date, status, business_id
    into v_discount, v_rate, v_due, v_status, v_business
    from public.invoices where id = p_invoice_id;
  if not found then return; end if;

  if pg_trigger_depth() = 0 and public.is_end_user_request()
     and not public.is_business_writer(v_business) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select coalesce(sum(line_total), 0),
         coalesce(sum(line_total * coalesce(vat_rate, v_rate)), 0),
         coalesce(bool_or(vat_rate is not null and vat_rate <> v_rate), false)
    into v_subtotal, v_weighted, v_mixed
    from public.invoice_items where invoice_id = p_invoice_id;
  if v_mixed and v_subtotal > 0 then
    -- Each line's own VAT; the invoice discount shrinks every line by the same share.
    v_vat := round(v_weighted / 100.0 * greatest(v_subtotal - v_discount, 0) / v_subtotal, 2);
  else
    v_vat := round(greatest(v_subtotal - v_discount, 0) * v_rate / 100.0, 2);
  end if;
  v_total := round(greatest(v_subtotal - v_discount, 0) + v_vat, 2);
  select coalesce(sum(amount), 0) into v_paid
    from public.payments where invoice_id = p_invoice_id;

  if v_status not in ('void', 'draft') then
    if v_paid >= v_total and v_total > 0 then v_status := 'paid';
    elsif v_paid > 0 and v_due is not null and v_due < public.business_today() then v_status := 'overdue';
    elsif v_paid > 0 then v_status := 'partial';
    elsif v_due is not null and v_due < public.business_today() then v_status := 'overdue';
    else v_status := 'sent';
    end if;
  end if;

  perform set_config('raqimo.internal', 'on', true);
  update public.invoices
     set subtotal = v_subtotal, vat_amount = v_vat, total = v_total, vat_mixed = v_mixed,
         amount_paid = case when v_status = 'void' then 0 else v_paid end,
         status = v_status, updated_at = now(),
         paid_at = case when v_status = 'paid' then coalesce(paid_at, now()) else null end
   where id = p_invoice_id;
  perform set_config('raqimo.internal', 'off', true);
end $function$;

-- ─── 3. Checkout: lines keep their product's rate ─────────────────────────
create or replace function public.order_checkout(p_order_id uuid, p_mode text default 'sent', p_method text default 'cash',
                                                 p_due date default null, p_discount numeric default 0)
returns uuid language plpgsql security definer set search_path = public as $$
declare o record; v_inv uuid; v_total numeric; v_cur public.currency_code; v_pos int := 0; it record; v_vat numeric;
        v_sub numeric; v_disc numeric := round(coalesce(p_discount, 0), 2); v_role text; v_name text;
begin
  select * into o from public.orders where id = p_order_id for update;
  if o.id is null or not public.has_business_role(o.business_id, array['owner','admin','accountant','sales','staff']) then
    raise exception 'Order not found.' using errcode = 'P0001', hint = 'order_not_found';
  end if;
  if o.invoice_id is not null then
    raise exception 'This order already has an invoice.' using errcode = 'P0001', hint = 'order_already_invoiced';
  end if;
  if o.status in ('draft','cancelled') then
    raise exception 'Confirm the order before invoicing it.' using errcode = 'P0001', hint = 'order_not_live';
  end if;
  if p_mode not in ('draft','sent','paid_now') then
    raise exception 'Unknown checkout mode.' using errcode = 'P0001', hint = 'invoice_status_not_allowed';
  end if;
  if not exists (select 1 from public.order_items where order_id = o.id) then
    raise exception 'The order has no items.' using errcode = 'P0001', hint = 'invoice_status_not_allowed';
  end if;
  select coalesce(sum(round(quantity * unit_price, 2)), 0) into v_sub from public.order_items where order_id = o.id;
  if v_disc < 0 or v_disc > v_sub then
    raise exception 'The discount must be between 0 and the sale subtotal.' using errcode = 'P0001', hint = 'discount_invalid';
  end if;
  v_cur := coalesce(nullif(o.currency_code, '')::public.currency_code, public.business_currency(o.business_id));
  select greatest(0, least(100, coalesce(default_vat_rate, 0))) into v_vat from public.businesses where id = o.business_id;
  v_vat := coalesce(v_vat, 0);

  -- The rate each line is sold at, kept on the order line for returns.
  update public.order_items oi
     set vat_rate = case when p.vat_rate is not null and p.vat_rate <> v_vat then greatest(0, least(100, p.vat_rate)) end
    from public.products p
   where oi.order_id = o.id and p.id = oi.product_id and p.business_id = o.business_id
     and oi.vat_rate is distinct from (case when p.vat_rate is not null and p.vat_rate <> v_vat then greatest(0, least(100, p.vat_rate)) end);

  insert into public.invoices (business_id, customer_id, status, currency, issue_date, due_date,
                               discount_amount, vat_rate, notes, created_by, subtotal, total, order_id, deal_id)
  values (o.business_id, o.customer_id,
          (case when p_mode = 'draft' then 'draft' else 'sent' end)::public.invoice_status,
          v_cur, public.business_today(),
          coalesce(p_due, case when p_mode = 'paid_now' then public.business_today() else public.business_today() + 7 end),
          v_disc, v_vat, 'Order ' || coalesce(o.order_number, ''), auth.uid(), 0, 0, o.id, o.deal_id)
  returning id into v_inv;

  for it in select * from public.order_items where order_id = o.id order by id loop
    insert into public.invoice_items (invoice_id, product_id, description, quantity, unit_price, position, vat_rate)
    values (v_inv, it.product_id, it.description, it.quantity, it.unit_price, v_pos, it.vat_rate);
    v_pos := v_pos + 1;
  end loop;

  update public.orders set invoice_id = v_inv where id = o.id;

  if p_mode = 'paid_now' then
    select total into v_total from public.invoices where id = v_inv;
    insert into public.payments (business_id, invoice_id, amount, currency, method, reference, paid_at, created_by)
    values (o.business_id, v_inv, v_total, v_cur, coalesce(nullif(p_method, ''), 'cash')::public.payment_method,
            o.order_number, now(), auth.uid());
  end if;

  if v_disc > 0 and v_sub > 0 and v_disc / v_sub >= 0.10 then
    select m.role::text, coalesce(nullif(m.display_name, ''), nullif(pr.full_name, ''), 'A team member') into v_role, v_name
      from public.business_members m left join public.profiles pr on pr.id = m.user_id
     where m.business_id = o.business_id and m.user_id = auth.uid();
    if coalesce(v_role, '') not in ('owner', 'admin') then
      perform public.os_alert_managers(o.business_id, 'till_discount',
        'Large discount given', 'تم منح خصم كبير',
        v_name || ' gave ' || v_disc::text || ' ' || v_cur::text || ' off (' || round(v_disc / v_sub * 100)::text || '%) on ' || coalesce(o.order_number, '') || '.',
        v_name || ' منح خصم ' || v_disc::text || ' ' || v_cur::text || ' (' || round(v_disc / v_sub * 100)::text || '%) على ' || coalesce(o.order_number, '') || '.',
        jsonb_build_object('route', 'ops-orders', 'order_id', o.id));
    end if;
  end if;
  return v_inv;
end $$;
revoke all on function public.order_checkout(uuid, text, text, date, numeric) from public, anon;
grant execute on function public.order_checkout(uuid, text, text, date, numeric) to authenticated, service_role;

-- ─── 4. Receipt ───────────────────────────────────────────────────────────
create or replace function public.pos_receipt(p_order_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare o record; i record; b record;
begin
  select * into o from public.orders where id = p_order_id;
  if o.id is null or not public.has_business_role(o.business_id, array['owner','admin','accountant','sales','staff']) then
    raise exception 'Order not found.' using errcode = 'P0001', hint = 'order_not_found';
  end if;
  select * into i from public.invoices where id = o.invoice_id;
  select coalesce(nullif(business_name, ''), name) as name, coalesce(nullif(business_name_ar, ''), name_ar) as name_ar,
         address, phone, tax_number, commercial_register
    into b from public.businesses where id = o.business_id;
  return jsonb_build_object(
    'business', jsonb_build_object('name', b.name, 'nameAr', b.name_ar, 'address', b.address, 'phone', b.phone,
                                   'taxNumber', b.tax_number, 'commercialRegister', b.commercial_register),
    'orderNumber', o.order_number,
    'invoiceNumber', i.invoice_number,
    'issuedAt', coalesce(i.issued_at, i.created_at, o.created_at),
    'currency', coalesce(i.currency::text, o.currency_code),
    'subtotal', coalesce(i.subtotal, o.total),
    'discount', coalesce(i.discount_amount, 0),
    'vatRate', coalesce(i.vat_rate, 0),
    'vatMixed', coalesce(i.vat_mixed, false),
    'vatAmount', coalesce(i.vat_amount, 0),
    'total', coalesce(i.total, o.total),
    'paid', coalesce(i.amount_paid, 0),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('method', method::text, 'amount', amount) order by paid_at)
                            from public.payments where invoice_id = i.id), '[]'::jsonb),
    'items', coalesce((select jsonb_agg(jsonb_build_object('description', description, 'quantity', quantity, 'unitPrice', unit_price,
                                                           'lineTotal', line_total, 'vatRate', coalesce(vat_rate, i.vat_rate, 0)) order by id)
                         from public.order_items where order_id = o.id), '[]'::jsonb)
  );
end $$;
revoke all on function public.pos_receipt(uuid) from public, anon;
grant execute on function public.pos_receipt(uuid) to authenticated, service_role;

-- ─── 5. Returns: each line's own VAT ──────────────────────────────────────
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
    'vatMixed', coalesce(i.vat_mixed, false),
    'discount', coalesce(i.discount_amount, 0),
    'subtotal', coalesce(i.subtotal, o.total),
    'total', coalesce(i.total, o.total),
    'returnedTotal', coalesce((select sum(total) from public.pos_returns where order_id = o.id), 0),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'orderItemId', it.id, 'productId', it.product_id, 'description', it.description,
               'quantity', it.quantity, 'unitPrice', it.unit_price,
               'vatRate', coalesce(it.vat_rate, i.vat_rate, 0),
               'returned', coalesce((select sum(ri.quantity) from public.pos_return_items ri where ri.order_item_id = it.id), 0))
             order by it.id)
        from public.order_items it where it.order_id = o.id), '[]'::jsonb)
  );
end $$;

create or replace function public.pos_return_make(p_order_id uuid, p_lines jsonb, p_kind text, p_reason text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  o record; i record; l record; v_lines jsonb; v_id uuid; v_no text; v_year text; v_n int;
  v_base numeric := 0; v_net numeric; v_vat numeric; v_total numeric; v_left numeric; v_ratio numeric; v_weighted numeric;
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

  select coalesce(sum(r.qty * it.unit_price), 0), coalesce(sum(r.qty * it.unit_price * coalesce(it.vat_rate, i.vat_rate, 0)), 0)
    into v_base, v_weighted
    from jsonb_to_recordset(v_lines) as r(order_item_id uuid, qty numeric) join public.order_items it on it.id = r.order_item_id;
  v_ratio := case when i.subtotal > 0 then least(1, v_base / i.subtotal) else 0 end;
  v_net := round((i.subtotal - i.discount_amount) * v_ratio, 2);
  if coalesce(i.vat_mixed, false) and i.subtotal > 0 then
    -- The returned lines' own VAT, shrunk by the sale's discount like the invoice.
    v_vat := round(v_weighted / 100.0 * greatest(i.subtotal - i.discount_amount, 0) / i.subtotal, 2);
  else
    v_vat := round(i.vat_amount * v_ratio, 2);
  end if;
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
    'currency', r.currency, 'vatRate', i.vat_rate, 'vatMixed', coalesce(i.vat_mixed, false),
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
