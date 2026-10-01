-- ═════════════════════════════════════════════════════════════════════
-- Expense receipts — private storage, business-scoped.
--
-- The web app already called /expenses/:id/receipt/* and showed "Stored
-- securely" next to every expense, but neither the endpoints nor a bucket
-- existed, so no receipt was ever saved. This adds the real thing:
--
--   bucket  expense-receipts   PRIVATE (no public URLs), 8 MB, images + PDF
--   path    <business_id>/<expense_id>/<timestamp>.<ext>
--   read    any member of the business (via short-lived signed URLs)
--   write   owner / admin / accountant of the business
--   column  expenses.receipt_path   (receipt_url is kept for old rows)
-- ═════════════════════════════════════════════════════════════════════

alter table public.expenses add column if not exists receipt_path text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('expense-receipts', 'expense-receipts', false, 8388608,
        array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Logos: SVG is no longer accepted (it can carry script).
update storage.buckets
   set allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp']
 where id = 'business-logos';

create or replace function public.can_access_receipt(object_name text, p_write boolean)
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.business_members m
     where m.business_id = public.safe_uuid((storage.foldername(object_name))[1])
       and m.user_id = auth.uid()
       and (not p_write or m.role in ('owner', 'admin', 'accountant'))
  );
$$;
revoke all on function public.can_access_receipt(text, boolean) from public, anon;
grant execute on function public.can_access_receipt(text, boolean) to authenticated, service_role;

drop policy if exists expense_receipts_read on storage.objects;
create policy expense_receipts_read on storage.objects
  for select to authenticated
  using (bucket_id = 'expense-receipts' and public.can_access_receipt(name, false));

drop policy if exists expense_receipts_insert on storage.objects;
create policy expense_receipts_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'expense-receipts' and public.can_access_receipt(name, true));

drop policy if exists expense_receipts_update on storage.objects;
create policy expense_receipts_update on storage.objects
  for update to authenticated
  using (bucket_id = 'expense-receipts' and public.can_access_receipt(name, true))
  with check (bucket_id = 'expense-receipts' and public.can_access_receipt(name, true));

drop policy if exists expense_receipts_delete on storage.objects;
create policy expense_receipts_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'expense-receipts' and public.can_access_receipt(name, true));
