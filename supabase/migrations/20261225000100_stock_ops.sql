-- Phase D: Stock operations hardening.
-- • products.allow_negative_stock  — per-product opt-in for overdrafts (services, pre-order)
-- • os_apply_stock_movement updated — raises stock_insufficient when stock would go negative
--   and allow_negative_stock is false. The existing trigger is replaced in-place.
-- • order-item count guard on order_checkout already exists; this adds the stock guard.

-- ─── 1. products.allow_negative_stock ───────────────────────────────
alter table public.products
  add column if not exists allow_negative_stock boolean not null default false;

-- ─── 2. os_apply_stock_movement — guard against negative ────────────
-- Replaces the spine version which had no negativity check.
create or replace function public.os_apply_stock_movement()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_track boolean;
  v_allow boolean;
  v_qty   numeric;
begin
  select track_stock, coalesce(allow_negative_stock, false), stock_qty
    into v_track, v_allow, v_qty
    from public.products
   where id = new.product_id and business_id = new.business_id;

  if v_track and not v_allow and v_qty + new.qty_change < 0 then
    raise exception 'Not enough stock (% available, % requested).',
      v_qty, abs(new.qty_change)
      using errcode = 'P0001', hint = 'stock_insufficient';
  end if;

  update public.products
     set stock_qty = stock_qty + new.qty_change,
         track_stock = true
   where id = new.product_id and business_id = new.business_id;
  return new;
end $$;
-- trigger already exists; this replaces the function in-place.
