-- Sizes and colours: a variant is an ordinary product row (its own barcode,
-- price and stock) that points to its style (parent_id) and says what it is
-- (variant_label, e.g. "M · Blue"). Because it is a normal product, stock,
-- orders, invoices, returns, low-stock alerts and reports work unchanged.
--
-- One level only: a style has variants; a variant has none. Both belong to the
-- same business. Deleting a style keeps sold variants (parent_id set null).

alter table public.products add column if not exists parent_id uuid references public.products(id) on delete set null;
alter table public.products add column if not exists variant_label text;
alter table public.products drop constraint if exists products_variant_label_len;
alter table public.products add constraint products_variant_label_len
  check (variant_label is null or char_length(variant_label) between 1 and 80);
create index if not exists products_parent_idx on public.products (parent_id) where parent_id is not null;
create unique index if not exists products_variant_label_uniq
  on public.products (parent_id, lower(variant_label)) where parent_id is not null;

create or replace function public.products_variant_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare p record;
begin
  if new.parent_id is null then return new; end if;
  if new.parent_id = new.id then
    raise exception 'A product cannot be its own size or colour.' using errcode = 'P0001', hint = 'variant_parent_invalid';
  end if;
  select id, business_id, parent_id into p from public.products where id = new.parent_id;
  if p.id is null or p.business_id <> new.business_id then
    raise exception 'That product is not in this business.' using errcode = 'P0001', hint = 'variant_parent_invalid';
  end if;
  if p.parent_id is not null then
    raise exception 'A size or colour cannot have its own sizes.' using errcode = 'P0001', hint = 'variant_parent_invalid';
  end if;
  if exists (select 1 from public.products c where c.parent_id = new.id) then
    raise exception 'This product has its own sizes, so it cannot be a size of another.' using errcode = 'P0001', hint = 'variant_parent_invalid';
  end if;
  if new.variant_label is null or btrim(new.variant_label) = '' then
    raise exception 'Name the size or colour.' using errcode = 'P0001', hint = 'variant_label_required';
  end if;
  new.variant_label := btrim(new.variant_label);
  return new;
end $$;
revoke all on function public.products_variant_guard() from public, anon, authenticated;

drop trigger if exists products_variant_guard on public.products;
create trigger products_variant_guard before insert or update of parent_id, variant_label on public.products
  for each row execute function public.products_variant_guard();
