-- Restores to the repo the commerce rules already live in production (they were
-- applied with 20261213000200 but missing from this file set): stock follows the
-- order lifecycle, a delivered delivery closes its order, and order_checkout
-- turns a live order into exactly one invoice. Identical to production; idempotent.

create or replace function public.os_order_stock_sync()
returns trigger language plpgsql security definer set search_path = public as $$
declare live_old boolean := old.status not in ('draft','cancelled');
        live_new boolean := new.status not in ('draft','cancelled');
begin
  if live_old = live_new then return new; end if;
  insert into public.stock_movements (business_id, product_id, qty_change, reason, order_id, created_by)
  select new.business_id, i.product_id,
         case when live_new then -i.quantity else i.quantity end,
         case when live_new then 'sale' else 'return' end, new.id, auth.uid()
    from public.order_items i
    join public.products p on p.id = i.product_id and p.business_id = new.business_id and p.track_stock
   where i.order_id = new.id;
  return new;
end $$;
drop trigger if exists orders_stock_sync on public.orders;
create trigger orders_stock_sync after update of status on public.orders
  for each row execute function public.os_order_stock_sync();

create or replace function public.os_order_item_stock()
returns trigger language plpgsql security definer set search_path = public as $$
declare st text; pid uuid; bid uuid; delta numeric; oid uuid;
begin
  oid := coalesce(new.order_id, old.order_id);
  select status into st from public.orders where id = oid;
  if st is null or st in ('draft','cancelled') then return null; end if;
  if tg_op = 'INSERT' then pid := new.product_id; bid := new.business_id; delta := -new.quantity;
  elsif tg_op = 'DELETE' then pid := old.product_id; bid := old.business_id; delta := old.quantity;
  else
    if new.product_id is distinct from old.product_id then
      raise exception 'Remove the line and add a new one to change the product.' using errcode = 'P0001', hint = 'order_item_product_locked';
    end if;
    pid := new.product_id; bid := new.business_id; delta := old.quantity - new.quantity;
  end if;
  if pid is null or delta = 0 then return null; end if;
  if not exists (select 1 from public.products where id = pid and business_id = bid and track_stock) then return null; end if;
  insert into public.stock_movements (business_id, product_id, qty_change, reason, order_id, created_by)
  values (bid, pid, delta, case when delta < 0 then 'sale' else 'return' end, oid, auth.uid());
  return null;
end $$;
drop trigger if exists order_items_stock on public.order_items;
create trigger order_items_stock after insert or delete or update on public.order_items
  for each row execute function public.os_order_item_stock();

create or replace function public.os_delivery_closes_order()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'delivered' and old.status is distinct from 'delivered' and new.order_id is not null then
    update public.orders set status = 'delivered'
     where id = new.order_id and business_id = new.business_id and status not in ('delivered','cancelled');
  end if;
  return new;
end $$;
drop trigger if exists deliveries_close_order on public.deliveries;
create trigger deliveries_close_order after update of status on public.deliveries
  for each row execute function public.os_delivery_closes_order();

create or replace function public.order_checkout(p_order_id uuid, p_mode text default 'sent', p_method text default 'cash', p_due date default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare o record; v_inv uuid; v_total numeric; v_cur public.currency_code; v_pos int := 0; it record;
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

  insert into public.invoices (business_id, customer_id, status, currency, issue_date, due_date,
                               discount_amount, vat_rate, notes, created_by, subtotal, total, order_id, deal_id)
  values (o.business_id, o.customer_id,
          (case when p_mode = 'draft' then 'draft' else 'sent' end)::public.invoice_status,
          v_cur, public.business_today(),
          coalesce(p_due, case when p_mode = 'paid_now' then public.business_today() else public.business_today() + 7 end),
          0, 0, 'Order ' || coalesce(o.order_number, ''), auth.uid(), 0, 0, o.id, o.deal_id)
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
