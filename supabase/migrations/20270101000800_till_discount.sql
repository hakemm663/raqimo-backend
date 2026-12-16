-- A discount on the whole sale at the till. It is the invoice's own
-- discount_amount, so VAT is charged on (subtotal - discount) by recalc_invoice
-- and Reports already count it under discounts.
--
-- order_checkout gains p_discount (default 0). The 4-argument version is
-- replaced, not overloaded, so existing callers (API, pos_exchange) resolve to
-- this one unambiguously.
--
-- Owners and admins discount freely. When anyone else gives 10% or more,
-- managers get a notification (till_discount), so a large discount is never
-- silent.

drop function if exists public.order_checkout(uuid, text, text, date);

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

  insert into public.invoices (business_id, customer_id, status, currency, issue_date, due_date,
                               discount_amount, vat_rate, notes, created_by, subtotal, total, order_id, deal_id)
  values (o.business_id, o.customer_id,
          (case when p_mode = 'draft' then 'draft' else 'sent' end)::public.invoice_status,
          v_cur, public.business_today(),
          coalesce(p_due, case when p_mode = 'paid_now' then public.business_today() else public.business_today() + 7 end),
          v_disc, coalesce(v_vat, 0), 'Order ' || coalesce(o.order_number, ''), auth.uid(), 0, 0, o.id, o.deal_id)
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

alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type = any (array[
  'invoice_viewed','payment_received','overdue_alert','installment_due','subscription_activated','account_health','invoice_created','overdue_digest','general','order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed','deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned','followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low','team_joined','task_mention','task_comment','conversation_assigned','inbox_sla_breached','channel_error','channel_token_expiring','deals_stale','followups_overdue','invoice_recurring_created','invoice_recurring_failed','budget_warning','budget_exceeded','expense_unusual',
  'welcome','trial_day','trial_ended','proposal_accepted','proposal_rejected','proposal_expired','proposals_expiring','delivery_arriving',
  'shift_difference','pos_return','till_discount'
]::text[]));
