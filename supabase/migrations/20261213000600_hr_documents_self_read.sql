-- Employees can open their own HR documents (path <business>/<their user id>/…);
-- uploading and deleting stay owner/admin only.
create or replace function public.can_read_own_hr_document(object_name text)
returns boolean
language sql stable
security definer
set search_path = public
as $$
  select (storage.foldername(object_name))[2] = auth.uid()::text
     and exists (
       select 1 from public.business_members m
        where m.business_id = public.safe_uuid((storage.foldername(object_name))[1])
          and m.user_id = auth.uid()
     );
$$;
revoke all on function public.can_read_own_hr_document(text) from public, anon;
grant execute on function public.can_read_own_hr_document(text) to authenticated, service_role;

drop policy if exists hr_documents_read on storage.objects;
create policy hr_documents_read on storage.objects for select to authenticated
  using (bucket_id = 'hr-documents'
         and (public.can_access_hr_document(name) or public.can_read_own_hr_document(name)));
