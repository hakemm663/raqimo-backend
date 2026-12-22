-- G2 (A10): per-collection access for the legacy workspace store (public.workspace_collections).
--
-- Before: every member (viewer, cashier, courier included) could READ every collection of the business — the team
-- list with e-mails, employees/HR, the audit trail, AI provider/integration configs, leads and deals — and
-- accountant/sales/staff/courier could OVERWRITE any collection by name (the old "for all" write policy also
-- granted SELECT to them).
--
-- After: one role list per collection, for read and for write (owner and admin always; write ⊆ read).
-- A collection not in the list is owner/admin only (default deny).
-- The API mirrors this table in src/modules/workspace/workspace-collections.ts (a spec fails on drift).
--
-- Production safety:
--   * No data is changed, moved or deleted. Only who can see/save rows changes.
--   * Additive + idempotent: create or replace / drop policy if exists. Safe to run twice.
--   * workspace_collections is a small table (one row per business x module) — the policy swap takes a brief
--     ACCESS EXCLUSIVE lock; lock_timeout keeps it from queueing behind a long reader.
--   * Service-role callers (backend admin(), work_import as owner/admin) are not affected.
-- NOT applied by the agent team — the lead applies it after the owner approves.
--
-- Rollback (restores the 20261213000400 behaviour exactly):
--   drop policy if exists workspace_collections_read on public.workspace_collections;
--   drop policy if exists workspace_collections_insert on public.workspace_collections;
--   drop policy if exists workspace_collections_update on public.workspace_collections;
--   create policy workspace_collections_read on public.workspace_collections
--     for select using (public.is_business_member(business_id));
--   create policy workspace_collections_write on public.workspace_collections
--     for all using (public.has_business_role(business_id, array['owner','admin','accountant','sales','staff','courier']))
--     with check (public.has_business_role(business_id, array['owner','admin','accountant','sales','staff','courier']));
--   -- then re-run the workspace_save() definition from 20261213000400_workspace_collections.sql
--   drop function if exists public.workspace_collection_roles(text, boolean);

set lock_timeout = '5s';

-- Role list for one collection. p_write = false → who may read, true → who may save.
create or replace function public.workspace_collection_roles(p_collection text, p_write boolean)
returns text[] language sql immutable set search_path = public as $$
  select coalesce(
    (select case when p_write then t.w else t.r end
       from (values
    ('businessProfile', array['owner','admin','accountant','viewer','sales','staff','courier','cashier'], array['owner','admin']),
    ('companies', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('contacts', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('leads', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('deals', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('activities', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('savedLeadFilters', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('socialAccounts', array['owner','admin','accountant','viewer','sales'], array['owner','admin']),
    ('whatsappTemplates', array['owner','admin','accountant','viewer','sales'], array['owner','admin']),
    ('conversations', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('messages', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('socialCampaigns', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('socialPosts', array['owner','admin','accountant','viewer','sales'], array['owner','admin','sales']),
    ('reminderRules', array['owner','admin','accountant','viewer','sales'], array['owner','admin']),
    ('catalog', array['owner','admin','accountant','viewer','sales','staff'], array['owner','admin','sales','staff']),
    ('warehouses', array['owner','admin','accountant','viewer','sales','staff'], array['owner','admin','sales','staff']),
    ('inventory', array['owner','admin','accountant','viewer','sales','staff'], array['owner','admin','sales','staff']),
    ('stockMovements', array['owner','admin','accountant','viewer','sales','staff'], array['owner','admin','sales','staff']),
    ('orders', array['owner','admin','accountant','viewer','sales','staff'], array['owner','admin','sales','staff']),
    ('deliveries', array['owner','admin','accountant','viewer','sales','staff','courier'], array['owner','admin','sales','staff','courier'])

       ) as t(c, r, w)
      where t.c = p_collection),
    array['owner','admin']);
$$;
revoke all on function public.workspace_collection_roles(text, boolean) from public, anon;
grant execute on function public.workspace_collection_roles(text, boolean) to authenticated, service_role;

drop policy if exists workspace_collections_read on public.workspace_collections;
create policy workspace_collections_read on public.workspace_collections
  for select using (public.has_business_role(business_id, public.workspace_collection_roles(collection, false)));

-- The old "for all" policy also granted SELECT to its roles — it must go.
drop policy if exists workspace_collections_write on public.workspace_collections;
drop policy if exists workspace_collections_insert on public.workspace_collections;
create policy workspace_collections_insert on public.workspace_collections
  for insert with check (public.has_business_role(business_id, public.workspace_collection_roles(collection, true)));
drop policy if exists workspace_collections_update on public.workspace_collections;
create policy workspace_collections_update on public.workspace_collections
  for update using (public.has_business_role(business_id, public.workspace_collection_roles(collection, true)))
  with check (public.has_business_role(business_id, public.workspace_collection_roles(collection, true)));

-- Same function signature and errors as before; the role check is now per collection.
create or replace function public.workspace_save(p_business_id uuid, p_collection text, p_data jsonb, p_expected bigint)
returns bigint language plpgsql security invoker set search_path = public as $$
declare v bigint;
begin
  if not public.has_business_role(p_business_id, public.workspace_collection_roles(p_collection, true)) then
    raise exception 'You do not have permission to save this.' using errcode = '42501', hint = 'collection_forbidden';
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

reset lock_timeout;
