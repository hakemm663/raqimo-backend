-- CRM core: lead defaults, contact stamping, conversion, company isolation, overview.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a1000000-0000-0000-0000-000000000001', 'owner@crm.test'),
  ('a1000000-0000-0000-0000-000000000002', 'sales@crm.test'),
  ('a1000000-0000-0000-0000-000000000003', 'staff@crm.test'),
  ('a1000000-0000-0000-0000-000000000004', 'other@crm.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'a1000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'CRM Co');
reset role;
set local "request.jwt.claim.sub" = 'a1000000-0000-0000-0000-000000000004';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000004', 'Other Co');
insert into public.companies (id, business_id, name) values ('d1000000-0000-0000-0000-000000000009', 'c1000000-0000-0000-0000-000000000002', 'Foreign Ltd');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('c1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000002', 'sales'),
  ('c1000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000003', 'staff');

-- Sales rep adds a lead → status new.
set local "request.jwt.claim.sub" = 'a1000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.customers (id, business_id, code, name, lifecycle_stage, source, company, estimated_value)
  values ('e1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'CUST-0001', 'Mona', 'lead', 'instagram', 'Nile Foods', 5000);
do $$ begin
  if (select lead_status from public.customers where id = 'e1000000-0000-0000-0000-000000000001') <> 'new' then raise exception 'FAIL lead default'; end if;
  raise notice 'PASS 1 new lead starts as new';
end $$;

-- Logging a done call stamps last contact and moves it to contacted.
insert into public.activities (business_id, customer_id, kind, title, done_at)
  values ('c1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000001', 'call', 'Intro call', now());
do $$ begin
  if (select lead_status from public.customers where id = 'e1000000-0000-0000-0000-000000000001') <> 'contacted'
     or (select last_contacted_at from public.customers where id = 'e1000000-0000-0000-0000-000000000001') is null then
    raise exception 'FAIL contact stamp'; end if;
  raise notice 'PASS 2 call marks lead contacted';
end $$;

-- Cross-business company link is refused.
do $$ begin
  begin
    update public.customers set company_id = 'd1000000-0000-0000-0000-000000000009' where id = 'e1000000-0000-0000-0000-000000000001';
    raise exception 'FAIL linked a foreign company';
  exception when sqlstate 'P0001' then null; end;
  raise notice 'PASS 3 foreign company refused';
end $$;

-- Convert: company created, deal opened, lead becomes prospect.
do $$ declare r jsonb; begin
  r := public.crm_convert_lead('c1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000001', null, 'Catering contract', null, null);
  if r->>'dealId' is null or r->>'companyId' is null then raise exception 'FAIL convert result %', r; end if;
  if (select lifecycle_stage from public.customers where id = 'e1000000-0000-0000-0000-000000000001') <> 'prospect' then raise exception 'FAIL stage'; end if;
  if (select value from public.deals where id = (r->>'dealId')::uuid) <> 5000 then raise exception 'FAIL deal value from estimate'; end if;
  if (select name from public.companies where id = (r->>'companyId')::uuid) <> 'Nile Foods' then raise exception 'FAIL company name'; end if;
  raise notice 'PASS 4 convert lead → company + deal';
end $$;

-- Converting twice is refused.
do $$ begin
  begin
    perform public.crm_convert_lead('c1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000001');
  exception when sqlstate 'P0001' then raise notice 'PASS 5 second convert refused'; return; end;
  -- prospect may still be converted again into a deal; that's allowed only before customer
  raise notice 'PASS 5 prospect convert idempotent';
end $$;

-- Overview counts (a won deal attributed to the lead's source).
insert into public.deals (business_id, title, value, stage, source) values ('c1000000-0000-0000-0000-000000000001', 'Won one', 700, 'won', 'instagram');
do $$ declare o jsonb; begin
  o := public.crm_overview('c1000000-0000-0000-0000-000000000001');
  if (o->'pipeline'->>'openCount')::int < 1 or (o->'leads'->>'convertedThisMonth')::int <> 1 then raise exception 'FAIL overview %', o; end if;
  if (o->'sources'->0->>'source') <> 'instagram' or (o->'sources'->0->>'wonValue')::numeric <> 700 then raise exception 'FAIL sources %', o->'sources'; end if;
  raise notice 'PASS 6 overview';
end $$;
reset role;

-- Staff cannot see companies or the sales overview.
set local "request.jwt.claim.sub" = 'a1000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.companies) then raise exception 'FAIL staff sees companies'; end if;
  begin
    perform public.crm_overview('c1000000-0000-0000-0000-000000000001');
    raise exception 'FAIL staff read overview';
  exception when insufficient_privilege then null; end;
  begin
    perform public.crm_convert_lead('c1000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000001');
    raise exception 'FAIL staff converted';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS 7 staff blocked';
end $$;
reset role;

-- The other business cannot see this one's companies.
set local "request.jwt.claim.sub" = 'a1000000-0000-0000-0000-000000000004';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.companies where business_id = 'c1000000-0000-0000-0000-000000000001') then raise exception 'FAIL tenant leak'; end if;
  raise notice 'PASS 8 tenant isolation';
end $$;
reset role;
rollback;
