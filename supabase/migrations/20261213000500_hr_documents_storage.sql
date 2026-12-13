-- HR documents (employment contracts, IDs, certificates).
--   bucket  hr-documents  PRIVATE, 10 MB, PDF + images
--   path    <business_id>/<employee_ref>/<timestamp>.<ext>
-- Only owners and admins of that business can read or write; viewing is via
-- 5-minute signed URLs minted by the API under the caller's own JWT.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('hr-documents', 'hr-documents', false, 10485760,
        array['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create or replace function public.can_access_hr_document(object_name text)
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.business_members m
     where m.business_id = public.safe_uuid((storage.foldername(object_name))[1])
       and m.user_id = auth.uid()
       and m.role in ('owner', 'admin')
  );
$$;
revoke all on function public.can_access_hr_document(text) from public, anon;
grant execute on function public.can_access_hr_document(text) to authenticated, service_role;

drop policy if exists hr_documents_read on storage.objects;
create policy hr_documents_read on storage.objects for select to authenticated
  using (bucket_id = 'hr-documents' and public.can_access_hr_document(name));
drop policy if exists hr_documents_insert on storage.objects;
create policy hr_documents_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'hr-documents' and public.can_access_hr_document(name));
drop policy if exists hr_documents_delete on storage.objects;
create policy hr_documents_delete on storage.objects for delete to authenticated
  using (bucket_id = 'hr-documents' and public.can_access_hr_document(name));
