-- ═════════════════════════════════════════════════════════════════════
-- Product intelligence  (Intelligence Engine — Phase 5)
--
-- The invoice remembers what was sold. We capture an optional cost/original
-- price per line (NEVER shown on the invoice — it's for the owner's margin
-- intelligence only), and roll up per-product sales so the app can show best
-- sellers, margin leaders and slow movers without the user tracking anything.
-- ═════════════════════════════════════════════════════════════════════

-- Per-line original/cost price. Optional, private to the business, never
-- rendered on the public invoice or PDF.
alter table public.invoice_items add column if not exists cost_price numeric(14,2);

-- Product default cost + denormalised sales rollups.
alter table public.products add column if not exists cost_price    numeric(14,2);
alter table public.products add column if not exists times_sold    int           not null default 0;
alter table public.products add column if not exists total_qty     numeric(14,3) not null default 0;
alter table public.products add column if not exists total_revenue numeric(14,2) not null default 0;
alter table public.products add column if not exists last_sold_at  timestamptz;

-- Recompute one product's rollups from its non-void invoice lines. Idempotent.
create or replace function public.recompute_product_stats(p_product_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.products p set
    times_sold    = coalesce(s.cnt, 0),
    total_qty     = coalesce(s.qty, 0),
    total_revenue = coalesce(s.rev, 0),
    last_sold_at  = s.last_at,
    updated_at    = now()
  from (
    select ii.product_id,
           count(*)                    as cnt,
           sum(ii.quantity)            as qty,
           sum(ii.line_total)          as rev,
           max(i.created_at)           as last_at
    from public.invoice_items ii
    join public.invoices i on i.id = ii.invoice_id and i.status <> 'void'
    where ii.product_id = p_product_id
    group by ii.product_id
  ) s
  where p.id = p_product_id;

  -- No sales left → zero it out.
  update public.products
     set times_sold = 0, total_qty = 0, total_revenue = 0, last_sold_at = null, updated_at = now()
   where id = p_product_id
     and not exists (select 1 from public.invoice_items where product_id = p_product_id);
end; $$;

-- Keep rollups current as invoice lines change.
create or replace function public.invoice_items_product_stats()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.product_id is not null then perform public.recompute_product_stats(old.product_id); end if;
    return old;
  end if;
  if new.product_id is not null then perform public.recompute_product_stats(new.product_id); end if;
  if tg_op = 'UPDATE' and old.product_id is not null and old.product_id is distinct from new.product_id then
    perform public.recompute_product_stats(old.product_id);
  end if;
  return new;
end; $$;

drop trigger if exists invoice_items_product_stats_trg on public.invoice_items;
create trigger invoice_items_product_stats_trg
  after insert or update or delete on public.invoice_items
  for each row execute function public.invoice_items_product_stats();

-- Backfill existing products from historical invoice lines.
do $$
declare r record;
begin
  for r in select distinct product_id from public.invoice_items where product_id is not null loop
    perform public.recompute_product_stats(r.product_id);
  end loop;
end $$;
