-- Pharmacy batches and expiry dates, and prescription-only items.
--
-- A product that tracks batches (products.track_batches) holds its stock in
-- product_batches: batch number, expiry date, how many came in and how many
-- are left. The stock ledger stays the one source of truth — every movement
-- still goes through stock_movements and os_apply_stock_movement — and that
-- trigger now also keeps the batches right:
--
--   • receiving: batch_receive() makes/extends a batch and records a
--     'purchase' movement pointing at it (stock_movements.batch_id);
--   • selling ('sale' / 'order_reserve'): taken from the batch that expires
--     first (FEFO), never from an expired one. If only expired stock is left
--     the sale is refused (hint batch_expired) unless the product allows
--     selling below zero;
--   • returns / cancelled orders: put back into the earliest-expiring batch
--     they could have come from;
--   • write-off: batch_write_off() records an 'adjustment' against one batch.
--
-- Stock that existed before a product tracked batches stays "without batch"
-- (stock_qty minus the batches' total) and is sold after fresh batches.
-- products.next_expiry is the earliest expiry that still has stock, for the
-- till and the catalogue. A daily sweep alerts managers 30 and 7 days before,
-- on the day, and the day after a batch with stock expires.
--
-- products.rx_only marks prescription-only medicines; the till asks the
-- cashier to confirm the prescription was checked.

-- ─── 1. Products ──────────────────────────────────────────────────────────
alter table public.products add column if not exists track_batches boolean not null default false;
alter table public.products add column if not exists rx_only boolean not null default false;
alter table public.products add column if not exists next_expiry date;

-- ─── 2. Batches ───────────────────────────────────────────────────────────
create table if not exists public.product_batches (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  batch_no text check (batch_no is null or char_length(batch_no) between 1 and 60),
  expiry_date date not null,
  qty_received numeric not null check (qty_received > 0),
  qty_left numeric not null default 0 check (qty_left >= 0),
  cost_price numeric check (cost_price is null or cost_price >= 0),
  created_by uuid references auth.users(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  constraint product_batches_left_le_received check (qty_left <= qty_received)
);
create unique index if not exists product_batches_uniq
  on public.product_batches (product_id, expiry_date, lower(coalesce(batch_no, '')));
create index if not exists product_batches_expiry_idx
  on public.product_batches (business_id, expiry_date) where qty_left > 0;
create index if not exists product_batches_product_idx
  on public.product_batches (product_id, expiry_date) where qty_left > 0;

alter table public.product_batches enable row level security;
drop policy if exists product_batches_read on public.product_batches;
create policy product_batches_read on public.product_batches for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales','staff']));
-- Writes only through batch_receive / batch_write_off and the stock trigger.
revoke insert, update, delete on public.product_batches from anon, authenticated;
grant select on public.product_batches to authenticated;

alter table public.stock_movements add column if not exists batch_id uuid
  references public.product_batches(id) on delete set null;

-- next_expiry follows the batches.
create or replace function public.product_batches_sync()
returns trigger language plpgsql security definer set search_path = public as $$
declare pid uuid := coalesce(new.product_id, old.product_id);
begin
  update public.products
     set next_expiry = (select min(expiry_date) from public.product_batches where product_id = pid and qty_left > 0)
   where id = pid;
  return null;
end $$;
revoke all on function public.product_batches_sync() from public, anon, authenticated;
drop trigger if exists product_batches_sync on public.product_batches;
create trigger product_batches_sync after insert or update or delete on public.product_batches
  for each row execute function public.product_batches_sync();

-- ─── 3. Stock trigger: batches aware ──────────────────────────────────────
create or replace function public.os_apply_stock_movement()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_track boolean; v_allow boolean; v_qty numeric; v_batches boolean;
  v_today date := public.business_today();
  v_selling boolean := new.reason in ('sale', 'order_reserve');
  v_need numeric; v_take numeric; v_batched numeric; v_fresh numeric; v_loose numeric;
  b record;
begin
  select track_stock, coalesce(allow_negative_stock, false), stock_qty, coalesce(track_batches, false)
    into v_track, v_allow, v_qty, v_batches
    from public.products
   where id = new.product_id and business_id = new.business_id;

  if v_track and not v_allow and v_qty + new.qty_change < 0 then
    raise exception 'Not enough stock (% available, % requested).',
      v_qty, abs(new.qty_change)
      using errcode = 'P0001', hint = 'stock_insufficient';
  end if;

  if new.batch_id is not null then
    -- Receiving into, or writing off from, one named batch.
    if not exists (select 1 from public.product_batches
                    where id = new.batch_id and product_id = new.product_id and business_id = new.business_id) then
      raise exception 'That batch is not for this product.' using errcode = 'P0001', hint = 'batch_invalid';
    end if;
    update public.product_batches set qty_left = qty_left + new.qty_change
     where id = new.batch_id and qty_left + new.qty_change between 0 and qty_received;
    if not found then
      raise exception 'That batch does not have that many.' using errcode = 'P0001', hint = 'batch_insufficient';
    end if;

  elsif v_batches and new.qty_change < 0 then
    v_need := -new.qty_change;
    select coalesce(sum(qty_left), 0), coalesce(sum(qty_left) filter (where expiry_date >= v_today), 0)
      into v_batched, v_fresh
      from public.product_batches where product_id = new.product_id and qty_left > 0;
    v_loose := greatest(v_qty - v_batched, 0); -- stock from before batches were tracked

    if v_selling and not v_allow and v_need > v_fresh + v_loose then
      raise exception 'Only expired stock is left of this item (% expired). Write it off from Stock.', v_batched - v_fresh
        using errcode = 'P0001', hint = 'batch_expired';
    end if;

    -- Fresh batches first, earliest expiry first; a sale never touches an expired one.
    for b in select id, qty_left from public.product_batches
              where product_id = new.product_id and qty_left > 0 and expiry_date >= v_today
              order by expiry_date, created_at for update loop
      exit when v_need <= 0;
      v_take := least(v_need, b.qty_left);
      update public.product_batches set qty_left = qty_left - v_take where id = b.id;
      v_need := v_need - v_take;
    end loop;
    -- Then stock without a batch.
    v_need := v_need - least(v_need, v_loose);
    -- A correction (or a sale allowed below zero) may still take expired units.
    if v_need > 0 then
      for b in select id, qty_left from public.product_batches
                where product_id = new.product_id and qty_left > 0 and expiry_date < v_today
                order by expiry_date, created_at for update loop
        exit when v_need <= 0;
        v_take := least(v_need, b.qty_left);
        update public.product_batches set qty_left = qty_left - v_take where id = b.id;
        v_need := v_need - v_take;
      end loop;
    end if;

  elsif v_batches and new.qty_change > 0 and new.reason in ('return', 'order_release') then
    -- Back into the earliest-expiring fresh batch it could have left.
    v_need := new.qty_change;
    for b in select id, qty_received - qty_left as room from public.product_batches
              where product_id = new.product_id and qty_left < qty_received and expiry_date >= v_today
              order by expiry_date, created_at for update loop
      exit when v_need <= 0;
      v_take := least(v_need, b.room);
      update public.product_batches set qty_left = qty_left + v_take where id = b.id;
      v_need := v_need - v_take;
    end loop;
    -- Anything more stays as stock without a batch.
  end if;

  update public.products
     set stock_qty = stock_qty + new.qty_change,
         track_stock = true
   where id = new.product_id and business_id = new.business_id;
  return new;
end $$;

-- ─── 4. Receive into batches ──────────────────────────────────────────────
-- p_items: [{ product_id, qty, expiry (YYYY-MM-DD), batch_no?, cost?, note? }, …]
-- The same batch number and expiry for a product adds to that batch.
create or replace function public.batch_receive(p_business uuid, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  it jsonb; v_pid uuid; v_qty numeric; v_exp date; v_no text; v_cost numeric; v_batch uuid; v_name text;
  v_today date := public.business_today(); v_out jsonb := '[]'::jsonb;
begin
  if not public.has_business_role(p_business, array['owner','admin','staff']) then
    raise exception 'You cannot record stock for this business.' using errcode = '42501', hint = 'forbidden';
  end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 1000 then
    raise exception 'Send between 1 and 1000 batches.' using errcode = 'P0001', hint = 'batch_invalid';
  end if;

  for it in select value from jsonb_array_elements(p_items) loop
    begin
      v_pid := (it ->> 'product_id')::uuid;
      v_qty := (it ->> 'qty')::numeric;
      v_exp := (it ->> 'expiry')::date;
      v_cost := nullif(it ->> 'cost', '')::numeric;
    exception when others then
      raise exception 'A batch has a wrong product, quantity, date or cost.' using errcode = 'P0001', hint = 'batch_invalid';
    end;
    v_no := nullif(btrim(coalesce(it ->> 'batch_no', '')), '');

    select name into v_name from public.products where id = v_pid and business_id = p_business;
    if v_name is null then
      raise exception 'That product is not in this business.' using errcode = 'P0001', hint = 'batch_invalid';
    end if;
    if exists (select 1 from public.products where parent_id = v_pid) then
      raise exception '% has sizes — receive each size instead.', v_name using errcode = 'P0001', hint = 'batch_invalid';
    end if;
    if v_qty is null or v_qty <= 0 or v_qty > 1000000 then
      raise exception 'Quantity for % must be more than 0.', v_name using errcode = 'P0001', hint = 'batch_invalid';
    end if;
    if v_exp is null then
      raise exception 'Add the expiry date for %.', v_name using errcode = 'P0001', hint = 'batch_expiry_required';
    end if;
    if v_exp < v_today then
      raise exception 'The expiry date for % (%) has already passed.', v_name, v_exp using errcode = 'P0001', hint = 'batch_already_expired';
    end if;
    if v_no is not null and char_length(v_no) > 60 then
      raise exception 'Batch number is too long.' using errcode = 'P0001', hint = 'batch_invalid';
    end if;
    if v_cost is not null and v_cost < 0 then
      raise exception 'Cost cannot be negative.' using errcode = 'P0001', hint = 'batch_invalid';
    end if;

    update public.products set track_batches = true, track_stock = true
     where id = v_pid and not (track_batches and track_stock);

    select id into v_batch from public.product_batches
     where product_id = v_pid and expiry_date = v_exp and lower(coalesce(batch_no, '')) = lower(coalesce(v_no, ''))
     for update;
    if v_batch is null then
      insert into public.product_batches (business_id, product_id, batch_no, expiry_date, qty_received, qty_left, cost_price)
      values (p_business, v_pid, v_no, v_exp, v_qty, 0, v_cost)
      returning id into v_batch;
    else
      update public.product_batches set qty_received = qty_received + v_qty, cost_price = coalesce(v_cost, cost_price)
       where id = v_batch;
    end if;

    insert into public.stock_movements (business_id, product_id, qty_change, reason, note, created_by, batch_id)
    values (p_business, v_pid, v_qty, 'purchase',
            coalesce(nullif(btrim(coalesce(it ->> 'note', '')), ''),
                     'Batch ' || coalesce(v_no, '—') || ' · exp ' || to_char(v_exp, 'YYYY-MM-DD')),
            auth.uid(), v_batch);

    v_out := v_out || jsonb_build_object('product_id', v_pid, 'batch_id', v_batch, 'qty', v_qty, 'expiry', v_exp);
  end loop;
  return v_out;
end $$;
revoke all on function public.batch_receive(uuid, jsonb) from public, anon;
grant execute on function public.batch_receive(uuid, jsonb) to authenticated, service_role;

-- ─── 5. Write off a batch (expired, damaged, recalled) ───────────────────
create or replace function public.batch_write_off(p_business uuid, p_batch uuid, p_qty numeric default null, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare b record; v_qty numeric;
begin
  if not public.has_business_role(p_business, array['owner','admin','staff']) then
    raise exception 'You cannot record stock for this business.' using errcode = '42501', hint = 'forbidden';
  end if;
  select pb.*, p.name into b from public.product_batches pb join public.products p on p.id = pb.product_id
   where pb.id = p_batch and pb.business_id = p_business;
  if b.id is null then
    raise exception 'Batch not found.' using errcode = 'P0001', hint = 'batch_invalid';
  end if;
  v_qty := coalesce(p_qty, b.qty_left);
  if v_qty <= 0 or v_qty > b.qty_left then
    raise exception 'That batch has % left.', b.qty_left using errcode = 'P0001', hint = 'batch_insufficient';
  end if;
  insert into public.stock_movements (business_id, product_id, qty_change, reason, note, created_by, batch_id)
  values (p_business, b.product_id, -v_qty, 'adjustment',
          coalesce(nullif(btrim(coalesce(p_note, '')), ''),
                   case when b.expiry_date < public.business_today() then 'Expired — written off' else 'Written off' end
                   || ' · batch ' || coalesce(b.batch_no, '—') || ' · exp ' || to_char(b.expiry_date, 'YYYY-MM-DD')),
          auth.uid(), b.id);
  return jsonb_build_object('batch_id', b.id, 'written_off', v_qty, 'left', b.qty_left - v_qty);
end $$;
revoke all on function public.batch_write_off(uuid, uuid, numeric, text) from public, anon;
grant execute on function public.batch_write_off(uuid, uuid, numeric, text) to authenticated, service_role;

-- ─── 6. Daily expiry alerts ───────────────────────────────────────────────
-- Fires on fixed days (30 / 7 / 0 before, and the day after), so each batch
-- alerts at most four times without any "already sent" bookkeeping.
create or replace function public.batches_expiry_sweep()
returns jsonb language plpgsql security definer set search_path = public as $$
declare today date := public.business_today(); r record; n_soon int := 0; n_expired int := 0;
begin
  for r in select b.business_id, count(*) c, min(b.expiry_date) first_day,
                  array_to_string((array_agg(distinct p.name))[1:3], ', ') names
             from public.product_batches b join public.products p on p.id = b.product_id
            where b.qty_left > 0 and b.expiry_date in (today, today + 7, today + 30)
            group by b.business_id loop
    perform public.os_alert_managers(r.business_id, 'batch_expiring',
      r.c || ' batch(es) expire ' || case when r.first_day = today then 'today' when r.first_day = today + 7 then 'in 7 days' else 'in 30 days' end,
      r.c || ' تشغيلة تنتهي صلاحيتها ' || case when r.first_day = today then 'اليوم' when r.first_day = today + 7 then 'خلال 7 أيام' else 'خلال 30 يومًا' end,
      'Sell these first or return them to the supplier: ' || r.names || '.',
      'بِعها أولًا أو أرجعها للمورّد: ' || r.names || '.',
      jsonb_build_object('route', 'ops-inventory', 'action', 'expiring'));
    n_soon := n_soon + 1;
  end loop;

  for r in select b.business_id, count(*) c, sum(b.qty_left) units,
                  array_to_string((array_agg(distinct p.name))[1:3], ', ') names
             from public.product_batches b join public.products p on p.id = b.product_id
            where b.qty_left > 0 and b.expiry_date = today - 1
            group by b.business_id loop
    perform public.os_alert_managers(r.business_id, 'batch_expired',
      r.c || ' batch(es) expired', r.c || ' تشغيلة انتهت صلاحيتها',
      r.units || ' unit(s) can no longer be sold: ' || r.names || '. Write them off from Stock.',
      r.units || ' وحدة لم تعد صالحة للبيع: ' || r.names || '. اشطبها من المخزون.',
      jsonb_build_object('route', 'ops-inventory', 'action', 'expired'));
    n_expired := n_expired + 1;
  end loop;

  return jsonb_build_object('expiring', n_soon, 'expired', n_expired);
end $$;
revoke all on function public.batches_expiry_sweep() from public, anon, authenticated;
grant execute on function public.batches_expiry_sweep() to service_role;

-- ─── 7. Notification types ────────────────────────────────────────────────
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type = any (array[
  'invoice_viewed','payment_received','overdue_alert','installment_due','subscription_activated','account_health','invoice_created','overdue_digest','general','order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed','deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned','followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low','team_joined','task_mention','task_comment','conversation_assigned','inbox_sla_breached','channel_error','channel_token_expiring','deals_stale','followups_overdue','invoice_recurring_created','invoice_recurring_failed','budget_warning','budget_exceeded','expense_unusual',
  'welcome','trial_day','trial_ended','proposal_accepted','proposal_rejected','proposal_expired','proposals_expiring','delivery_arriving',
  'shift_difference','pos_return','till_discount',
  'batch_expiring','batch_expired'
]::text[]));
