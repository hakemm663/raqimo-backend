-- Product photos and collections, for shops that sell by sight (clothes,
-- pharmacy, café): the till shows each product's photo and filters by
-- collection ("Summer 2027", "Shirts", "Vitamins").
--
-- image_url  — what the app shows: a stored photo's public URL, or a link the
--              shop pasted / imported from its spreadsheet (http/https only).
-- image_path — set only for a photo stored in our bucket, so it can be removed.
-- collection — free text, one per product; sizes/colours inherit their style's.
--
-- Bucket: public read (photos are shown on the till and could appear on
-- receipts/catalogue pages), write only by an owner/admin/accountant of the
-- business whose id is the first path segment — the same people who can edit
-- products. Signed upload URLs are minted under the caller's JWT, so this
-- policy holds for them too (same pattern as business-logos).

alter table public.products add column if not exists image_url text;
alter table public.products add column if not exists image_path text;
alter table public.products add column if not exists collection text;

alter table public.products drop constraint if exists products_image_url_ok;
alter table public.products add constraint products_image_url_ok
  check (image_url is null or (char_length(image_url) <= 1000 and image_url ~* '^https?://'));
alter table public.products drop constraint if exists products_collection_len;
alter table public.products add constraint products_collection_len
  check (collection is null or char_length(collection) between 1 and 80);

create index if not exists products_collection_idx
  on public.products (business_id, lower(collection)) where collection is not null;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images', 'product-images', true, 5242880,
        array['image/png','image/jpeg','image/webp','image/avif'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create or replace function public.can_write_product_image(object_name text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.business_members m
    where m.business_id = public.safe_uuid((storage.foldername(object_name))[1])
      and m.user_id = auth.uid()
      and m.role in ('owner','admin','accountant')
  );
$$;
revoke all on function public.can_write_product_image(text) from public, anon;
grant execute on function public.can_write_product_image(text) to authenticated;

drop policy if exists product_images_insert on storage.objects;
create policy product_images_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'product-images' and public.can_write_product_image(name));

drop policy if exists product_images_update on storage.objects;
create policy product_images_update on storage.objects
  for update to authenticated
  using (bucket_id = 'product-images' and public.can_write_product_image(name))
  with check (bucket_id = 'product-images' and public.can_write_product_image(name));

drop policy if exists product_images_delete on storage.objects;
create policy product_images_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'product-images' and public.can_write_product_image(name));
