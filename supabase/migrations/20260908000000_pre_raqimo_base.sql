-- ═════════════════════════════════════════════════════════════════════
-- Pre-Raqimo base — the tables that existed on the live project BEFORE
-- 20260909000100_reconcile_live_schema.sql transformed it into Raqimo.
--
-- `20260909000100_reconcile_live_schema.sql` only ALTERs these six tables and
-- ADDs 'void' to the invoice_status enum — it assumes they already exist. On the
-- live project they did (created by the original hasebha schema); for a clean
-- `supabase db reset` from scratch they must be created first, which is what this
-- migration does. It mirrors, column-for-column, the pre-reconcile live schema
-- captured in _baseline_live_schema.sql and reproduced for the schema tests in
-- supabase/tests/00c_pre_raqimo_live_tables.sql.
--
-- Everything is idempotent (create ... if not exists, guarded enum), so it is a
-- safe no-op when applied to an environment that already has these objects (e.g.
-- production, whose base predates this file — see docs/ release notes for the
-- one-time `supabase migration repair` step that records it as applied there).
--
-- NOTE: the superseded originals (001_hasebha_core_schema,
-- 20260908000100_core_schema, 20260908000200_analytics_and_public) are kept in
-- the repo renamed with a leading underscore so the CLI treats them as history
-- and does not replay them — they conflict with this base + reconcile path.
-- ═════════════════════════════════════════════════════════════════════
create extension if not exists pgcrypto;

-- The pre-reconcile live enum was ('draft','sent','partial','paid','overdue',
-- 'cancelled'); reconcile then ADDs 'void'. Postgres forbids using a value added
-- by ALTER TYPE ... ADD VALUE in the SAME transaction, and `supabase db reset`
-- wraps each migration in one transaction — so reconcile's own ADD VALUE + use of
-- 'void' would fail there (it only works in run.sh because psql autocommits each
-- statement). Creating the enum WITH 'void' here commits it in this migration's
-- transaction; reconcile's ADD VALUE then becomes a harmless no-op. On an
-- environment that already has the type (e.g. production) the whole block is
-- skipped, so nothing changes there.
do $$ begin
  create type public.invoice_status as enum ('draft', 'sent', 'partial', 'paid', 'overdue', 'cancelled', 'void');
exception when duplicate_object then null; end $$;

create table if not exists public.businesses (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id),
  name text not null,
  currency_code text default 'EGP',
  instapay_handle text, wallet_number text, bank_details text,
  created_at timestamptz default now(),
  address text, bank_account_number text, bank_name text,
  business_name text, business_name_ar text, commercial_register varchar,
  default_currency_code varchar, default_tax_rate text, iban text,
  owner_name text, owner_name_ar text, phone text, tax_number text,
  vodafone_cash_number text
);
alter table public.businesses enable row level security;

create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  name text not null, phone text, email text,
  created_at timestamptz default now()
);
alter table public.customers enable row level security;

create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  customer_id uuid references public.customers(id),
  invoice_number text not null,
  currency_code text default 'EGP',
  subtotal numeric check (subtotal >= 0),
  discount numeric default 0 check (discount >= 0),
  tax numeric default 0 check (tax >= 0),
  total numeric check (total >= 0),
  amount_paid numeric default 0 check (amount_paid >= 0),
  status public.invoice_status default 'draft',
  notes text,
  issued_at timestamptz default now(), due_at timestamptz, paid_at timestamptz,
  created_at timestamptz default now()
);
alter table public.invoices enable row level security;

create table if not exists public.invoice_items (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  description text not null,
  quantity numeric default 1 check (quantity > 0),
  unit_price numeric check (unit_price >= 0),
  line_total numeric check (line_total >= 0),
  sort_order integer default 0
);
alter table public.invoice_items enable row level security;

create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  category text not null,
  amount numeric check (amount > 0),
  incurred_at timestamptz default now(),
  created_at timestamptz default now()
);
alter table public.expenses enable row level security;

create table if not exists public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  role text check (role in ('user', 'assistant')),
  content text, action text, action_data jsonb,
  created_at timestamptz default now()
);
alter table public.chat_messages enable row level security;
