-- ---------------------------------------------------------------------------
-- Self-service account deletion.
--
-- A user cannot delete their own auth.users row under RLS, and the app must NOT
-- use the service-role key in a user-facing route. The standard Supabase pattern
-- is a SECURITY DEFINER function that acts on auth.uid() only, executable by the
-- 'authenticated' role. The backend calls it with the caller's JWT (forUser).
-- ---------------------------------------------------------------------------

create or replace function public.delete_own_account()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not authenticated';
  end if;

  -- Businesses the caller OWNS are removed first. owner_id is ON DELETE RESTRICT,
  -- so the auth.users delete below would fail while any owned business remains.
  -- Deleting a business cascades all its data (invoices, customers, expenses,
  -- payments, members, ...) via ON DELETE CASCADE.
  delete from public.businesses where owner_id = uid;

  -- Remove the auth user. Cascades: profiles (ON DELETE CASCADE) and any
  -- remaining business_members rows where the user was only a member; audit rows
  -- keep with created_by set to null.
  delete from auth.users where id = uid;
end;
$$;

-- Only a signed-in user may run it, and it only ever touches its own auth.uid().
revoke all on function public.delete_own_account() from public, anon;
grant execute on function public.delete_own_account() to authenticated;
