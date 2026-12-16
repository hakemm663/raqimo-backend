-- One business type per account, a receipt footer, and a clearer
-- "expired stock" message at the till.
--
-- 1. Business type lock. A Raqimo account runs ONE kind of business: the type
--    is picked once during sign-up and then stays. Modules and features can
--    still be switched on and off; the type itself cannot be changed by the
--    app (any change from a signed-in user is refused). A second kind of
--    business means a second account. The same goes for opening another
--    business under the same account.
--    Exception: user ids in business_type_switchers (Raqimo's own development
--    accounts) may switch types and open more businesses. The list has no
--    client access; rows are added by hand with the service role.
--    Server-side work (service role, SQL) is not affected.
-- 2. businesses.receipt_footer: a short line printed at the bottom of till and
--    return receipts (return policy, thank-you note), at most 300 characters.
-- 3. os_apply_stock_movement: when some fresh stock is left but less than the
--    sale asks for, say how many can be sold instead of "only expired stock
--    is left". Nothing else in the function changes.

-- ─── 1. Business type lock ────────────────────────────────────────────────
create table if not exists public.business_type_switchers (
  user_id uuid primary key references auth.users(id) on delete cascade,
  note text,
  created_at timestamptz not null default now()
);
alter table public.business_type_switchers enable row level security;
revoke all on public.business_type_switchers from anon, authenticated;

create or replace function public.is_business_type_switcher()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.business_type_switchers where user_id = auth.uid());
$$;
revoke all on function public.is_business_type_switcher() from public, anon;
grant execute on function public.is_business_type_switcher() to authenticated, service_role;

-- Whether the caller may pick or change this business's type right now:
-- an owner/admin before the type is chosen, or a switcher.
create or replace function public.can_switch_business_type(p_business uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_business_admin(p_business)
     and (public.is_business_type_switcher()
          or exists (select 1 from public.businesses where id = p_business and business_type is null));
$$;
revoke all on function public.can_switch_business_type(uuid) from public, anon;
grant execute on function public.can_switch_business_type(uuid) to authenticated, service_role;

create or replace function public.businesses_type_lock()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.business_type is not null
     and new.business_type is distinct from old.business_type
     and public.is_end_user_request()
     and not public.is_business_type_switcher() then
    raise exception 'Your business type was set when you signed up and can''t be changed. To run another kind of business, create a separate Raqimo account.'
      using errcode = 'P0001', hint = 'business_type_locked';
  end if;
  return new;
end $$;
drop trigger if exists businesses_type_lock on public.businesses;
create trigger businesses_type_lock before update of business_type on public.businesses
  for each row execute function public.businesses_type_lock();

create or replace function public.businesses_one_per_account()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.is_end_user_request()
     and not public.is_business_type_switcher()
     and exists (select 1 from public.businesses where owner_id = new.owner_id) then
    raise exception 'This account already has a business. To run another one, create a separate Raqimo account.'
      using errcode = 'P0001', hint = 'business_limit';
  end if;
  return new;
end $$;
drop trigger if exists businesses_one_per_account on public.businesses;
create trigger businesses_one_per_account before insert on public.businesses
  for each row execute function public.businesses_one_per_account();

revoke all on function public.businesses_type_lock() from public, anon, authenticated;
revoke all on function public.businesses_one_per_account() from public, anon, authenticated;

-- ─── 2. Receipt footer ────────────────────────────────────────────────────
alter table public.businesses add column if not exists receipt_footer text;
do $$ begin
  alter table public.businesses add constraint businesses_receipt_footer_len
    check (receipt_footer is null or char_length(receipt_footer) <= 300);
exception when duplicate_object then null; end $$;

-- ─── 3. Clearer message when part of the stock has expired ────────────────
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
      if v_fresh + v_loose > 0 then
        raise exception 'Only % of this item can be sold; % more are expired. Write those off from Stock.',
          trim_scale(v_fresh + v_loose), trim_scale(v_batched - v_fresh)
          using errcode = 'P0001', hint = 'batch_expired';
      end if;
      raise exception 'Only expired stock is left of this item (% expired). Write it off from Stock.', trim_scale(v_batched - v_fresh)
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
