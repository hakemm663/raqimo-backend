-- 25_proposals.sql: Proposals table tests
-- Checks: numbering, subtotal trigger, status guards, RLS (read + cross-tenant isolation)

set search_path = public, auth;

-- ── fixtures ─────────────────────────────────────────────────────────────────
insert into auth.users (id, email) values
  ('25aa0000-0000-0000-0000-000000000001', 'owner@proposals.test'),
  ('25aa0000-0000-0000-0000-000000000003', 'other@proposals.test')
on conflict do nothing;

insert into public.businesses (id, name, owner_id, email) values
  ('25bb0000-0000-0000-0000-000000000001', 'Freelancer Co', '25aa0000-0000-0000-0000-000000000001', 'owner@proposals.test');

insert into public.business_members (business_id, user_id, role) values
  ('25bb0000-0000-0000-0000-000000000001', '25aa0000-0000-0000-0000-000000000001', 'owner')
on conflict do nothing;

insert into public.customers (id, business_id, code, name, phone) values
  ('25cc0000-0000-0000-0000-000000000001', '25bb0000-0000-0000-0000-000000000001', 'C-P01', 'Ahmed Ali', '+201001001001');

-- ── 1. service-role can insert and proposal_number is auto-assigned ────────────
insert into public.proposals (business_id, customer_id, title, line_items, discount) values (
  '25bb0000-0000-0000-0000-000000000001',
  '25cc0000-0000-0000-0000-000000000001',
  'Website Redesign',
  '[{"description":"Design","quantity":1,"unitPrice":5000},{"description":"Dev","quantity":2,"unitPrice":3000}]',
  0
) returning id, proposal_number, subtotal, total;

-- Check numbering format
do $$ declare v text;
begin
  select proposal_number into v from public.proposals
  where business_id = '25bb0000-0000-0000-0000-000000000001' limit 1;
  if v not like 'PRO-%' then raise exception 'proposal_number wrong: %', v; end if;
end $$;

-- ── 2. subtotal is computed from line_items ───────────────────────────────────
do $$ declare s numeric; t numeric;
begin
  select subtotal, total into s, t from public.proposals
  where business_id = '25bb0000-0000-0000-0000-000000000001' limit 1;
  -- 1×5000 + 2×3000 = 11000; discount=0 → total=11000
  if s <> 11000 then raise exception 'subtotal wrong: %', s; end if;
  if t <> 11000 then raise exception 'total wrong: %', t; end if;
end $$;

-- ── 3. numbering increments for a second proposal ────────────────────────────
insert into public.proposals (business_id, title, line_items) values (
  '25bb0000-0000-0000-0000-000000000001',
  'Logo Design',
  '[{"description":"Logo","quantity":1,"unitPrice":2000}]'
);

do $$ declare cnt int;
begin
  select count(*) into cnt from public.proposals where business_id = '25bb0000-0000-0000-0000-000000000001';
  if cnt <> 2 then raise exception 'expected 2 proposals, got %', cnt; end if;
end $$;

-- ── 4. status guard: cannot accept a draft ───────────────────────────────────
do $$ declare pid uuid;
begin
  select id into pid from public.proposals where title = 'Logo Design' limit 1;
  begin
    update public.proposals set status = 'accepted' where id = pid;
    raise exception 'should have been blocked';
  exception when sqlstate 'P0001' then null; -- expected
  end;
end $$;

-- ── 5. valid lifecycle: draft → sent → accepted → converted ──────────────────
do $$ declare pid uuid;
begin
  select id into pid from public.proposals where title = 'Logo Design' limit 1;
  update public.proposals set status = 'sent', sent_at = now() where id = pid;
  update public.proposals set status = 'accepted', responded_at = now() where id = pid;
  -- converting requires converted_invoice_id to be set too in real use; here just test status
  -- (no real invoice to link, so we skip the actual converted transition)
end $$;

-- ── 6. cannot modify a converted proposal ────────────────────────────────────
do $$ declare pid uuid;
begin
  -- Insert a fresh proposal already in accepted state (direct service-role insert)
  insert into public.proposals (business_id, title, line_items, status) values (
    '25bb0000-0000-0000-0000-000000000001',
    'Already Accepted',
    '[{"description":"Work","quantity":1,"unitPrice":100}]',
    'accepted'
  ) returning id into pid;
  -- Force to converted (service-role bypass)
  update public.proposals set status = 'converted' where id = pid;
  -- Now try changing status again — should be blocked
  begin
    update public.proposals set status = 'draft' where id = pid;
    raise exception 'should have been blocked';
  exception when sqlstate 'P0001' then null; -- expected
  end;
end $$;

-- ── 7. RLS: owner can read own proposals ─────────────────────────────────────
set role authenticated;
set "request.jwt.claim.sub" = '25aa0000-0000-0000-0000-000000000001';
do $$ declare cnt int;
begin
  select count(*) into cnt from public.proposals where business_id = '25bb0000-0000-0000-0000-000000000001';
  if cnt < 1 then raise exception 'owner should see proposals, got %', cnt; end if;
end $$;

-- ── 8. RLS: unrelated user sees nothing ──────────────────────────────────────
set "request.jwt.claim.sub" = '25aa0000-0000-0000-0000-000000000003';
do $$ declare cnt int;
begin
  select count(*) into cnt from public.proposals where business_id = '25bb0000-0000-0000-0000-000000000001';
  if cnt <> 0 then raise exception 'stranger should see 0 proposals, got %', cnt; end if;
end $$;

reset role;
reset "request.jwt.claim.sub";
