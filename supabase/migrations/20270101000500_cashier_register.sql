-- Cashier register: a cashier role, cash-drawer shifts, receipts with the
-- invoice number and VAT, and VAT on till sales.
--
-- 1. member_role gains 'cashier'. A cashier has exactly the database rights
--    of 'staff' (has_business_role treats a cashier as staff wherever staff is
--    allowed), so every existing rule applies unchanged; the apps open only the
--    register for them.
-- 2. order_checkout bills at the business VAT rate (businesses.default_vat_rate,
--    0 = not VAT-registered), like invoices made by hand. Before this, order
--    invoices were always 0% and Reports under-counted output VAT.
-- 3. pos_shifts: one open shift per person per business. Opening cash, then
--    cash/other takings computed from that person's payments, then the count.
--    Managers are alerted when the drawer is short or over.
-- 4. pos_receipt(order): what the printed receipt needs, readable by the
--    cashier (who cannot open the finance ledger).

-- ── 1. cashier role ─────────────────────────────────────────────────────────
alter type public.member_role add value if not exists 'cashier';

create or replace function public.has_business_role(p_business_id uuid, p_roles text[])
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.business_members m
    where m.business_id = p_business_id and m.user_id = auth.uid()
      and (m.role::text = any(p_roles) or (m.role::text = 'cashier' and 'staff' = any(p_roles)))
  );
$$;

-- ── 2. VAT on order invoices ────────────────────────────────────────────────
create or replace function public.order_checkout(p_order_id uuid, p_mode text default 'sent', p_method text default 'cash', p_due date default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare o record; v_inv uuid; v_total numeric; v_cur public.currency_code; v_pos int := 0; it record; v_vat numeric;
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
  v_cur := coalesce(nullif(o.currency_code, '')::public.currency_code, public.business_currency(o.business_id));
  select greatest(0, least(100, coalesce(default_vat_rate, 0))) into v_vat from public.businesses where id = o.business_id;

  insert into public.invoices (business_id, customer_id, status, currency, issue_date, due_date,
                               discount_amount, vat_rate, notes, created_by, subtotal, total, order_id, deal_id)
  values (o.business_id, o.customer_id,
          (case when p_mode = 'draft' then 'draft' else 'sent' end)::public.invoice_status,
          v_cur, public.business_today(),
          coalesce(p_due, case when p_mode = 'paid_now' then public.business_today() else public.business_today() + 7 end),
          0, coalesce(v_vat, 0), 'Order ' || coalesce(o.order_number, ''), auth.uid(), 0, 0, o.id, o.deal_id)
  returning id into v_inv;

  for it in select * from public.order_items where order_id = o.id order by id loop
    insert into public.invoice_items (invoice_id, product_id, description, quantity, unit_price, position)
    values (v_inv, it.product_id, it.description, it.quantity, it.unit_price, v_pos);
    v_pos := v_pos + 1;
  end loop;

  update public.orders set invoice_id = v_inv where id = o.id;

  if p_mode = 'paid_now' then
    select total into v_total from public.invoices where id = v_inv;
    insert into public.payments (business_id, invoice_id, amount, currency, method, reference, paid_at, created_by)
    values (o.business_id, v_inv, v_total, v_cur, coalesce(nullif(p_method, ''), 'cash')::public.payment_method,
            o.order_number, now(), auth.uid());
  end if;
  return v_inv;
end $$;
revoke all on function public.order_checkout(uuid, text, text, date) from public, anon;
grant execute on function public.order_checkout(uuid, text, text, date) to authenticated, service_role;

-- ── 3. shifts ───────────────────────────────────────────────────────────────
create table if not exists public.pos_shifts (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses(id) on delete cascade,
  opened_by     uuid references auth.users(id) on delete set null,
  opened_at     timestamptz not null default now(),
  opening_cash  numeric(14,2) not null default 0 check (opening_cash >= 0),
  closed_at     timestamptz,
  closed_by     uuid references auth.users(id) on delete set null,
  cash_sales    numeric(14,2),
  other_sales   numeric(14,2),
  sales_count   integer,
  expected_cash numeric(14,2),
  counted_cash  numeric(14,2) check (counted_cash is null or counted_cash >= 0),
  difference    numeric(14,2),
  notes         text check (notes is null or char_length(notes) <= 500),
  created_at    timestamptz not null default now()
);
create unique index if not exists pos_shifts_one_open on public.pos_shifts (business_id, opened_by) where closed_at is null;
create index if not exists pos_shifts_business_idx on public.pos_shifts (business_id, opened_at desc);
alter table public.pos_shifts enable row level security;
drop policy if exists pos_shifts_read on public.pos_shifts;
create policy pos_shifts_read on public.pos_shifts for select to authenticated
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']) or opened_by = auth.uid());
-- Written only through the functions below.
revoke insert, update, delete on public.pos_shifts from anon, authenticated;

-- Takings of one shift: what its cashier collected while it was open, on
-- invoices that still count (a voided sale is not money in the drawer).
create or replace function public.pos_shift_totals(p_shift_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  with s as (select * from public.pos_shifts where id = p_shift_id),
  p as (
    select pay.method::text as method, pay.amount
      from public.payments pay
      join public.invoices i on i.id = pay.invoice_id and i.status <> 'void'
      join s on pay.business_id = s.business_id and pay.created_by = s.opened_by
     where pay.paid_at >= s.opened_at and (s.closed_at is null or pay.paid_at <= s.closed_at)
  )
  select jsonb_build_object(
    'cashSales',  coalesce((select sum(amount) from p where method = 'cash'), 0),
    'otherSales', coalesce((select sum(amount) from p where method <> 'cash'), 0),
    'salesCount', (select count(*) from p),
    'byMethod',   coalesce((select jsonb_object_agg(method, total) from (select method, sum(amount) total from p group by method) m), '{}'::jsonb)
  );
$$;
revoke all on function public.pos_shift_totals(uuid) from public, anon, authenticated;

create or replace function public.pos_shift_json(p_shift_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', s.id, 'openedAt', s.opened_at, 'openingCash', s.opening_cash, 'closedAt', s.closed_at,
    'cashier', coalesce(nullif(m.display_name, ''), nullif(pr.full_name, '')),
    'countedCash', s.counted_cash, 'difference', s.difference, 'notes', s.notes
  ) || t || jsonb_build_object('expectedCash', round(s.opening_cash + (t->>'cashSales')::numeric, 2))
  from public.pos_shifts s
  cross join lateral (select public.pos_shift_totals(s.id) t) tt
  left join public.business_members m on m.business_id = s.business_id and m.user_id = s.opened_by
  left join public.profiles pr on pr.id = s.opened_by
  where s.id = p_shift_id;
$$;
revoke all on function public.pos_shift_json(uuid) from public, anon, authenticated;

-- The caller's open shift (null when none).
create or replace function public.pos_shift_current(p_business uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v uuid;
begin
  if not public.has_business_role(p_business, array['owner','admin','sales','staff']) then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
  select id into v from public.pos_shifts where business_id = p_business and opened_by = auth.uid() and closed_at is null;
  return case when v is null then null else public.pos_shift_json(v) end;
end $$;

create or replace function public.pos_shift_open(p_business uuid, p_opening numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  if not public.has_business_role(p_business, array['owner','admin','sales','staff']) then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
  if p_opening is null or p_opening < 0 or p_opening > 10000000 then
    raise exception 'Enter the cash in the drawer (0 or more).' using errcode = 'P0001', hint = 'shift_opening_invalid';
  end if;
  if exists (select 1 from public.pos_shifts where business_id = p_business and opened_by = auth.uid() and closed_at is null) then
    raise exception 'Your shift is already open.' using errcode = 'P0001', hint = 'shift_already_open';
  end if;
  insert into public.pos_shifts (business_id, opened_by, opening_cash)
  values (p_business, auth.uid(), round(p_opening, 2)) returning id into v;
  return public.pos_shift_json(v);
end $$;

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
  v_expected := round(s.opening_cash + (t->>'cashSales')::numeric, 2);
  v_diff := round(p_counted - v_expected, 2);
  update public.pos_shifts set
    closed_at = now(), closed_by = auth.uid(),
    cash_sales = (t->>'cashSales')::numeric, other_sales = (t->>'otherSales')::numeric, sales_count = (t->>'salesCount')::int,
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

revoke all on function public.pos_shift_current(uuid) from public, anon;
revoke all on function public.pos_shift_open(uuid, numeric) from public, anon;
revoke all on function public.pos_shift_close(uuid, numeric, text) from public, anon;
grant execute on function public.pos_shift_current(uuid) to authenticated, service_role;
grant execute on function public.pos_shift_open(uuid, numeric) to authenticated, service_role;
grant execute on function public.pos_shift_close(uuid, numeric, text) to authenticated, service_role;

alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type = any (array[
  'invoice_viewed','payment_received','overdue_alert','installment_due','subscription_activated','account_health','invoice_created','overdue_digest','general','order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed','deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned','followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low','team_joined','task_mention','task_comment','conversation_assigned','inbox_sla_breached','channel_error','channel_token_expiring','deals_stale','followups_overdue','invoice_recurring_created','invoice_recurring_failed','budget_warning','budget_exceeded','expense_unusual',
  'welcome','trial_day','trial_ended','proposal_accepted','proposal_rejected','proposal_expired','proposals_expiring','delivery_arriving',
  'shift_difference'
]::text[]));

-- ── 4. receipt ──────────────────────────────────────────────────────────────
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
    'vatAmount', coalesce(i.vat_amount, 0),
    'total', coalesce(i.total, o.total),
    'paid', coalesce(i.amount_paid, 0),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('method', method::text, 'amount', amount) order by paid_at)
                            from public.payments where invoice_id = i.id), '[]'::jsonb),
    'items', coalesce((select jsonb_agg(jsonb_build_object('description', description, 'quantity', quantity, 'unitPrice', unit_price, 'lineTotal', line_total) order by id)
                         from public.order_items where order_id = o.id), '[]'::jsonb)
  );
end $$;
revoke all on function public.pos_receipt(uuid) from public, anon;
grant execute on function public.pos_receipt(uuid) to authenticated, service_role;
