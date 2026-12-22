-- G2 (A10): per-collection read/write roles on workspace_collections (migration 20261222001200).
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('72000000-0000-0000-0000-000000000001', 'owner@g2.test'),
  ('72000000-0000-0000-0000-000000000002', 'admin@g2.test'),
  ('72000000-0000-0000-0000-000000000003', 'accountant@g2.test'),
  ('72000000-0000-0000-0000-000000000004', 'viewer@g2.test'),
  ('72000000-0000-0000-0000-000000000005', 'sales@g2.test'),
  ('72000000-0000-0000-0000-000000000006', 'staff@g2.test'),
  ('72000000-0000-0000-0000-000000000007', 'courier@g2.test'),
  ('72000000-0000-0000-0000-000000000008', 'cashier@g2.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000001', 'G2 Co');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000002', 'admin'),
  ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000003', 'accountant'),
  ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000004', 'viewer'),
  ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000005', 'sales'),
  ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000006', 'staff'),
  ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000007', 'courier'),
  ('b7200000-0000-0000-0000-000000000001', '72000000-0000-0000-0000-000000000008', 'cashier');

-- Helper (test only): can the current user see collection c? / can they save it?
create function pg_temp.sees(c text) returns boolean language sql as $$
  select exists (select 1 from public.workspace_collections where business_id = 'b7200000-0000-0000-0000-000000000001' and collection = c) $$;
create function pg_temp.saves(c text) returns boolean language plpgsql as $$
declare v bigint;
begin
  select version into v from public.workspace_collections where business_id = 'b7200000-0000-0000-0000-000000000001' and collection = c;
  perform public.workspace_save('b7200000-0000-0000-0000-000000000001', c, '[{"id":"x"}]', coalesce(v, 0));
  return true;
exception when sqlstate '42501' then return false;
end $$;
grant execute on all functions in schema pg_temp to authenticated;

-- 1. Owner seeds every kind of collection (sensitive, CRM, ops, deliveries, profile, unknown key).
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$ declare c text; begin
  foreach c in array array['team','employees','auditEvents','aiProviders','integrations','leads','deals','catalog','deliveries','businessProfile','someFutureKey'] loop
    if not pg_temp.saves(c) then raise exception 'FAIL owner could not save %', c; end if;
  end loop;
  raise notice 'PASS 1 owner saves every collection';
end $$;
reset role;

-- 2. Admin reads and writes the sensitive ones.
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ begin
  if not (pg_temp.sees('team') and pg_temp.sees('employees') and pg_temp.sees('auditEvents') and pg_temp.sees('someFutureKey')) then raise exception 'FAIL admin read'; end if;
  if not (pg_temp.saves('team') and pg_temp.saves('aiProviders')) then raise exception 'FAIL admin write'; end if;
  raise notice 'PASS 2 admin full access';
end $$;
reset role;

-- 3. Viewer: profile + CRM + ops read; no sensitive; no writes.
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000004';
set local role authenticated;
do $$ declare c text; begin
  if not (pg_temp.sees('businessProfile') and pg_temp.sees('leads') and pg_temp.sees('catalog')) then raise exception 'FAIL viewer allowed reads'; end if;
  foreach c in array array['team','employees','auditEvents','aiProviders','integrations','someFutureKey'] loop
    if pg_temp.sees(c) then raise exception 'FAIL viewer sees %', c; end if;
  end loop;
  foreach c in array array['leads','businessProfile','team'] loop
    if pg_temp.saves(c) then raise exception 'FAIL viewer saved %', c; end if;
  end loop;
  raise notice 'PASS 3 viewer read-only, no sensitive collections';
end $$;
reset role;

-- 4. Sales: CRM read+write; cannot read/write team, employees, audit; cannot edit the profile or ops.
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000005';
set local role authenticated;
do $$ declare c text; n int; begin
  if not (pg_temp.sees('leads') and pg_temp.saves('leads') and pg_temp.saves('deals')) then raise exception 'FAIL sales CRM'; end if;
  foreach c in array array['team','employees','auditEvents','aiProviders','someFutureKey'] loop
    if pg_temp.sees(c) then raise exception 'FAIL sales sees %', c; end if;
    if pg_temp.saves(c) then raise exception 'FAIL sales saved %', c; end if;
  end loop;
  if pg_temp.saves('businessProfile') then raise exception 'FAIL sales edited the business profile'; end if;
  if not pg_temp.sees('businessProfile') then raise exception 'FAIL sales cannot read the profile'; end if;
  -- Straight to the table (PostgREST): no rows touched, insert refused.
  update public.workspace_collections set data = '[]' where business_id = 'b7200000-0000-0000-0000-000000000001' and collection = 'team';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL sales updated team directly'; end if;
  begin
    insert into public.workspace_collections (business_id, collection, data) values ('b7200000-0000-0000-0000-000000000001', 'roles', '[]');
    raise exception 'FAIL sales inserted roles directly';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS 4 sales limited to CRM/social';
end $$;
reset role;

-- 5. Staff: ops read+write, deliveries; no CRM, no sensitive.
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000006';
set local role authenticated;
do $$ declare c text; begin
  if not (pg_temp.sees('catalog') and pg_temp.saves('catalog') and pg_temp.saves('deliveries')) then raise exception 'FAIL staff ops'; end if;
  foreach c in array array['leads','deals','team','employees','auditEvents'] loop
    if pg_temp.sees(c) then raise exception 'FAIL staff sees %', c; end if;
  end loop;
  if pg_temp.saves('leads') then raise exception 'FAIL staff saved leads'; end if;
  raise notice 'PASS 5 staff limited to operations';
end $$;
reset role;

-- 6. Courier: deliveries only (+ profile read).
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000007';
set local role authenticated;
do $$ declare c text; begin
  if not (pg_temp.sees('deliveries') and pg_temp.saves('deliveries') and pg_temp.sees('businessProfile')) then raise exception 'FAIL courier deliveries'; end if;
  foreach c in array array['catalog','leads','team','employees'] loop
    if pg_temp.sees(c) then raise exception 'FAIL courier sees %', c; end if;
  end loop;
  if pg_temp.saves('catalog') then raise exception 'FAIL courier saved catalog'; end if;
  raise notice 'PASS 6 courier limited to deliveries';
end $$;
reset role;

-- 7. Cashier passes where staff is listed; still no CRM / sensitive.
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000008';
set local role authenticated;
do $$ begin
  if not (pg_temp.sees('catalog') and pg_temp.saves('catalog')) then raise exception 'FAIL cashier ops'; end if;
  if pg_temp.sees('leads') or pg_temp.sees('team') then raise exception 'FAIL cashier sees CRM/team'; end if;
  raise notice 'PASS 7 cashier = staff for operations';
end $$;
reset role;

-- 8. Accountant: reads CRM/ops (oversight), cannot write them, no sensitive.
set local "request.jwt.claim.sub" = '72000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  if not (pg_temp.sees('leads') and pg_temp.sees('catalog')) then raise exception 'FAIL accountant reads'; end if;
  if pg_temp.saves('leads') or pg_temp.saves('catalog') then raise exception 'FAIL accountant wrote'; end if;
  if pg_temp.sees('team') or pg_temp.sees('employees') then raise exception 'FAIL accountant sees sensitive'; end if;
  raise notice 'PASS 8 accountant read-only oversight';
end $$;
reset role;

-- 9. Matrix invariants: write ⊆ read, owner/admin everywhere, unknown = owner/admin only.
do $$ declare c text; r text[]; w text[]; begin
  foreach c in array array['businessProfile','companies','contacts','leads','deals','activities','savedLeadFilters','socialAccounts',
    'whatsappTemplates','conversations','messages','socialCampaigns','socialPosts','reminderRules','catalog','warehouses',
    'inventory','stockMovements','orders','deliveries','team','employees','auditEvents','zzUnknown'] loop
    r := public.workspace_collection_roles(c, false); w := public.workspace_collection_roles(c, true);
    if not (w <@ r) then raise exception 'FAIL % write not within read', c; end if;
    if not (array['owner','admin'] <@ w) then raise exception 'FAIL % managers cannot write', c; end if;
  end loop;
  if public.workspace_collection_roles('zzUnknown', false) <> array['owner','admin'] then raise exception 'FAIL unknown key not default-deny'; end if;
  raise notice 'PASS 9 matrix invariants';
end $$;
rollback;
