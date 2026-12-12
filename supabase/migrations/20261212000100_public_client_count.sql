-- Public marketing counter: how many people use Raqimo.
-- Returns only an aggregate number (no identities). Callable by the backend's
-- service role only; the public API caches it and never exposes auth data.
create or replace function public.public_client_count()
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::bigint
  from auth.users u
  where u.deleted_at is null
    and u.email_confirmed_at is not null
    and coalesce(u.is_anonymous, false) = false;
$$;

revoke all on function public.public_client_count() from public, anon, authenticated;
grant execute on function public.public_client_count() to service_role;
