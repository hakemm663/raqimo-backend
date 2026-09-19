-- ═════════════════════════════════════════════════════════════════════
-- Product auto-catalog (Intelligence Engine — Phase 5 fix)
--
-- Products previously tracked ONLY invoice lines that already carried a
-- product_id. Real invoices use free-text descriptions, so nothing was ever
-- cataloged and "Products & Profit" stayed empty. This catalogs a product from
-- every line item automatically (matched by name within the business), for both
-- new lines (trigger) and all historical ones (backfill), then rolls up sales.
-- Owner-only; the customer never sees any of this.
-- ═════════════════════════════════════════════════════════════════════

-- Find an existing product by name within the business, or create one. Fills a
-- missing cost from the line when we have one. SECURITY DEFINER so it works from
-- the invoice trigger regardless of the caller's RLS.
create or replace function public.find_or_create_product(
  p_business_id uuid, p_name text, p_name_ar text, p_unit_price numeric, p_cost_price numeric
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id  uuid;
  v_key text := lower(btrim(coalesce(p_name, '')));
begin
  if v_key = '' then return null; end if;

  select id into v_id
    from public.products
   where business_id = p_business_id
     and lower(btrim(name)) = v_key
   limit 1;

  if v_id is null then
    insert into public.products (business_id, name, name_ar, unit_price, cost_price)
    values (p_business_id, btrim(p_name), nullif(btrim(coalesce(p_name_ar, '')), ''),
            coalesce(p_unit_price, 0), p_cost_price)
    returning id into v_id;
  elsif p_cost_price is not null then
    update public.products
       set cost_price = coalesce(cost_price, p_cost_price), updated_at = now()
     where id = v_id;
  end if;

  return v_id;
end; $$;

-- BEFORE trigger: link every free-text line to a catalog product. The existing
-- AFTER stats trigger then rolls up times_sold / revenue / last_sold_at.
create or replace function public.invoice_items_autocatalog()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_biz uuid;
begin
  if new.product_id is null and coalesce(btrim(new.description), '') <> '' then
    select business_id into v_biz from public.invoices where id = new.invoice_id;
    if v_biz is not null then
      new.product_id := public.find_or_create_product(
        v_biz, new.description, new.description_ar, new.unit_price, new.cost_price);
    end if;
  end if;
  return new;
end; $$;

drop trigger if exists invoice_items_autocatalog_trg on public.invoice_items;
create trigger invoice_items_autocatalog_trg
  before insert or update on public.invoice_items
  for each row execute function public.invoice_items_autocatalog();

-- Backfill: catalog every historical free-text line, then recompute all rollups.
do $$
declare r record; v_biz uuid; v_pid uuid;
begin
  for r in
    select ii.id, ii.invoice_id, ii.description, ii.description_ar, ii.unit_price, ii.cost_price
      from public.invoice_items ii
     where ii.product_id is null and coalesce(btrim(ii.description), '') <> ''
  loop
    select business_id into v_biz from public.invoices where id = r.invoice_id;
    if v_biz is not null then
      v_pid := public.find_or_create_product(v_biz, r.description, r.description_ar, r.unit_price, r.cost_price);
      update public.invoice_items set product_id = v_pid where id = r.id;
    end if;
  end loop;

  for r in select distinct product_id as pid from public.invoice_items where product_id is not null loop
    perform public.recompute_product_stats(r.pid);
  end loop;
end $$;
