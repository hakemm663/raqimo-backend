-- ═════════════════════════════════════════════════════════════════════
-- Business logo upload  (web Settings)
--
-- A private-write / public-read bucket. Writes (upload / delete) are gated by
-- RLS to owners and admins of the business whose id prefixes the object path,
-- so a signed upload URL created under the caller's JWT (forUser) can only ever
-- target that business's folder. Reads are public: a logo appears on
-- customer-facing invoices anyway, and a stable public URL is the simplest thing
-- to embed in a PDF and return from GET /businesses/:id.
--
-- Path convention: "<businessId>/<filename>". The first path segment is the
-- business id and is what the policies check.
-- ═════════════════════════════════════════════════════════════════════

-- Persist both the served URL and the storage path (needed to delete the object).
alter table public.businesses add column if not exists logo_path text;

-- Safe uuid cast: returns null instead of erroring on a malformed path segment,
-- so a policy never throws on unexpected input.
create or replace function public.safe_uuid(p text)
returns uuid
language plpgsql
immutable
as $$
begin
  return p::uuid;
exception when others then
  return null;
end;
$$;

-- Bucket: public read, 5 MB cap, image types only (DB-level defence in depth on
-- top of the backend's own validation).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'business-logos', 'business-logos', true, 5242880,
  array['image/png','image/jpeg','image/webp','image/svg+xml']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- A caller may write into "<businessId>/…" only if they own or admin that
-- business. auth.uid() comes from the caller's JWT, so this holds for signed
-- upload URLs minted under forUser(jwt).
create or replace function public.can_write_business_logo(object_name text)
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
      and m.role in ('owner','admin')
  );
$$;

drop policy if exists business_logos_insert on storage.objects;
create policy business_logos_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'business-logos' and public.can_write_business_logo(name));

drop policy if exists business_logos_update on storage.objects;
create policy business_logos_update on storage.objects
  for update to authenticated
  using (bucket_id = 'business-logos' and public.can_write_business_logo(name))
  with check (bucket_id = 'business-logos' and public.can_write_business_logo(name));

drop policy if exists business_logos_delete on storage.objects;
create policy business_logos_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'business-logos' and public.can_write_business_logo(name));
