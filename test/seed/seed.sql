-- ============================================================================
-- e2e seed — 2 users / 2 businesses / cross-role membership
-- ============================================================================
-- Loaded against the LOCAL Supabase stack in Wave-2 (see seed-loader.ts). Keeps
-- the UUIDs in lockstep with test/seed/identities.ts so a test-auth-minted token
-- (sub = these ids) resolves to the seeded membership under real Postgres RLS.
--
-- Idempotent: safe to re-run. Owner memberships are created automatically by the
-- `businesses_enroll_owner` trigger; we add only the cross-role viewer row.
--
-- NOTE: data-platform owns final schema/seed correctness. This is the QA seed
-- PLAN; column lists mirror the core_schema migration as of this wave and may be
-- adjusted when the migration rewrite lands.
-- ============================================================================

begin;

-- ── Auth users (FK target for business_members / businesses.owner_id) ───────
insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, updated_at)
values
  ('0a000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'owner-a@raqimo.test', now(), now(), now()),
  ('0b000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'owner-b@raqimo.test', now(), now(), now())
on conflict (id) do nothing;

-- ── Businesses (owner enrolment is automatic via trigger) ───────────────────
insert into public.businesses (id, owner_id, name, default_currency)
values
  ('b1000000-0000-4000-8000-000000000001', '0a000000-0000-4000-8000-000000000001', 'Alpha Trading (test)', 'EGP'),
  ('b2000000-0000-4000-8000-000000000002', '0b000000-0000-4000-8000-000000000002', 'Beta Supplies (test)', 'EGP')
on conflict (id) do nothing;

-- ── Cross-role membership: User B is a VIEWER in Business 1 ──────────────────
-- (User A is NOT a member of Business 2 — the isolation target.)
insert into public.business_members (business_id, user_id, role)
values ('b1000000-0000-4000-8000-000000000001', '0b000000-0000-4000-8000-000000000002', 'viewer')
on conflict (business_id, user_id) do nothing;

-- ── A customer + a SENT invoice in Business 1 (public-link / isolation tests) ─
insert into public.customers (id, business_id, code, name, currency)
values ('c1000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000001', 'CUST-001', 'Test Customer', 'EGP')
on conflict (id) do nothing;

insert into public.invoices
  (id, business_id, customer_id, invoice_number, status, currency, issue_date, subtotal, vat_amount, total, amount_paid,
   public_share_token)
values
  ('a1000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000001',
   'c1000000-0000-4000-8000-000000000001', 'INV-TEST-001', 'sent', 'EGP', current_date,
   1000.00, 140.00, 1140.00, 0.00,
   'deadbeefdeadbeefdeadbeefdeadbeefdead')
on conflict (id) do nothing;

commit;
