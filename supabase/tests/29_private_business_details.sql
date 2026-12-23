-- Bank and registration details: by role through the functions, never straight from the table.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('ac000000-0000-0000-0000-000000000001', 'owner@bank.test'), ('ac000000-0000-0000-0000-000000000002', 'sales@bank.test'),
  ('ac000000-0000-0000-0000-000000000003', 'staff@bank.test'), ('ac000000-0000-0000-0000-000000000004', 'acct@bank.test'),
  ('ac000000-0000-0000-0000-000000000005', 'stranger@bank.test') on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'ac000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, bank_iban, bank_name, instapay_handle, eta_taxpayer_id)
values ('cc000000-0000-0000-0000-000000000001', 'ac000000-0000-0000-0000-000000000001', 'Bank Co', 'EG12', 'NBE', 'co@instapay', '99');
update public.businesses set bank_iban = 'EG13' where id = 'cc000000-0000-0000-0000-000000000001';
do $$ begin
  if (select b->>'bank_iban' from public.my_businesses() b) <> 'EG13' then raise exception 'FAIL owner cannot read or save the IBAN'; end if;
  raise notice 'PASS owner reads and saves bank details';
end $$;
reset role; set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values
  ('cc000000-0000-0000-0000-000000000001', 'ac000000-0000-0000-0000-000000000002', 'sales'),
  ('cc000000-0000-0000-0000-000000000001', 'ac000000-0000-0000-0000-000000000003', 'staff'),
  ('cc000000-0000-0000-0000-000000000001', 'ac000000-0000-0000-0000-000000000004', 'accountant');
set local role authenticated;
do $$
declare u text; r jsonb; i jsonb; n int;
begin
  foreach u in array array['1','2','3','4','5'] loop
    perform set_config('request.jwt.claim.sub', 'ac000000-0000-0000-0000-00000000000' || u, true);
    begin
      perform bank_iban from public.businesses;
      raise exception 'FAIL user % reads the IBAN from the table', u;
    exception when insufficient_privilege then null; end;
    select count(*) into n from public.businesses where name = 'Bank Co';
    if n <> (case when u = '5' then 0 else 1 end) then raise exception 'FAIL user % sees % rows', u, n; end if;
    select b into r from public.my_businesses() b;
    i := public.business_issuer('cc000000-0000-0000-0000-000000000001');
    if u in ('1','4') and (r->>'bank_iban' <> 'EG13' or r->>'eta_taxpayer_id' <> '99') then raise exception 'FAIL finance role % misses details', u; end if;
    if u in ('2','3') and (r->>'name' <> 'Bank Co' or r->>'bank_iban' is not null or r->>'eta_taxpayer_id' is not null) then raise exception 'FAIL employee % sees %', u, r; end if;
    if u = '5' and (r is not null or i is not null) then raise exception 'FAIL stranger sees %', r; end if;
    if u = '2' and i->>'bank_iban' <> 'EG13' then raise exception 'FAIL sales cannot print an invoice'; end if;
    if u = '3' and i is not null then raise exception 'FAIL staff reads the issuer'; end if;
  end loop;
  raise notice 'PASS bank details by role';
end $$;
-- The hidden list is exactly these nine: a new column needs a decision (grant it, or add it here and to my_businesses).
reset role;
do $$ declare hidden text; begin
  select string_agg(attname, ',' order by attname) into hidden from pg_attribute
  where attrelid = 'public.businesses'::regclass and attnum > 0 and not attisdropped
    and not has_column_privilege('authenticated', 'public.businesses', attname, 'select');
  if hidden is distinct from 'bank_account_number,bank_details,bank_iban,bank_name,commercial_register,eta_activity_code,eta_branch_id,eta_taxpayer_id,iban' then
    raise exception 'FAIL hidden columns are %', hidden; end if;
  raise notice 'PASS private column list';
end $$;
rollback;
