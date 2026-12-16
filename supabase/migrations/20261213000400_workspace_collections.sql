-- Raqimo v2 — server storage for the Business OS workspace modules.
-- The web app's modules (CRM, tasks & boards, social inbox, operations, HR,
-- intelligence, settings) keep their state as named collections. Until each
-- collection has its own relational model, it is stored here per business so
-- it is shared by the whole team, survives devices, and is backed up.
-- Finance (invoices, expenses, payments, customers, products) is NEVER stored
-- here — it lives in its own tables. Optimistic versioning prevents silent
-- overwrites when two people edit the same module.

create table if not exists public.workspace_collections (
  business_id uuid not null references public.businesses(id) on delete cascade,
  collection  text not null check (collection ~ '^[a-zA-Z][a-zA-Z0-9]{1,48}$'
                                   and collection not in ('invoices','expenses','payments','customers','products','version')),
  data        jsonb not null default '[]'::jsonb,
  version     bigint not null default 1,
  updated_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid() references auth.users(id) on delete set null,
  primary key (business_id, collection),
  constraint workspace_collections_size check (pg_column_size(data) <= 2000000)
);
alter table public.workspace_collections enable row level security;

drop policy if exists workspace_collections_read on public.workspace_collections;
create policy workspace_collections_read on public.workspace_collections
  for select using (public.is_business_member(business_id));
-- Everyone who works in the business can save (viewers only read).
drop policy if exists workspace_collections_write on public.workspace_collections;
create policy workspace_collections_write on public.workspace_collections
  for all using (public.has_business_role(business_id, array['owner','admin','accountant','sales','staff','courier']))
  with check (public.has_business_role(business_id, array['owner','admin','accountant','sales','staff','courier']));

grant select, insert, update on public.workspace_collections to authenticated;

-- Save one collection if nobody saved it in between (expected = current version).
-- Returns the new version, or raises P0001/version_conflict with the current one.
create or replace function public.workspace_save(p_business_id uuid, p_collection text, p_data jsonb, p_expected bigint)
returns bigint language plpgsql security invoker set search_path = public as $$
declare v bigint;
begin
  if not public.has_business_role(p_business_id, array['owner','admin','accountant','sales','staff','courier']) then
    raise exception 'You do not have permission to save this.' using errcode = '42501';
  end if;
  if p_expected is null or p_expected = 0 then
    insert into public.workspace_collections (business_id, collection, data, version, updated_by)
    values (p_business_id, p_collection, p_data, 1, auth.uid())
    on conflict (business_id, collection) do nothing
    returning version into v;
    if v is not null then return v; end if;
  else
    update public.workspace_collections
       set data = p_data, version = version + 1, updated_at = now(), updated_by = auth.uid()
     where business_id = p_business_id and collection = p_collection and version = p_expected
    returning version into v;
    if v is not null then return v; end if;
  end if;
  select version into v from public.workspace_collections where business_id = p_business_id and collection = p_collection;
  if v is null then
    raise exception 'You do not have permission to save this.' using errcode = '42501';
  end if;
  raise exception 'Someone else saved this module just now. Reload to get the latest.'
    using errcode = 'P0001', hint = 'version_conflict', detail = v::text;
end $$;
revoke all on function public.workspace_save(uuid, text, jsonb, bigint) from public, anon;
grant execute on function public.workspace_save(uuid, text, jsonb, bigint) to authenticated;
