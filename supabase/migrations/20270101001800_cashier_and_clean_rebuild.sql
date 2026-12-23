-- The app lets an owner add an employee as a cashier (team roles have allowed it
-- since the till shipped), but the HR record still refused that role.
alter table public.employees drop constraint if exists employees_access_role_check;
alter table public.employees add constraint employees_access_role_check
  check (access_role in ('admin','accountant','viewer','sales','courier','staff','cashier'));

-- On a fresh Supabase project pgcrypto lives in "extensions", which this function
-- could not see: rebuilding the database from these files left invoices failing.
alter function public.invoices_guard() set search_path = public, extensions;
