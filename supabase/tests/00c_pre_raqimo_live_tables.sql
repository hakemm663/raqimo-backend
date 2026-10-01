-- The pre-Raqimo tables that existed on the live project before
-- 20260909000100_reconcile_live_schema.sql (captured in _baseline_live_schema.sql).
-- Applying these first and then the migrations reproduces the live schema
-- column-for-column (verified against the live PostgREST schema, Oct 2026).
create extension if not exists pgcrypto;
do $$ begin create type public.invoice_status as enum ('draft','sent','partial','paid','overdue','cancelled'); exception when duplicate_object then null; end $$;
create table public.businesses (id uuid primary key default gen_random_uuid(), owner_id uuid not null references auth.users(id), name text not null, currency_code text default 'EGP', instapay_handle text, wallet_number text, bank_details text, created_at timestamptz default now(), address text, bank_account_number text, bank_name text, business_name text, business_name_ar text, commercial_register varchar, default_currency_code varchar, default_tax_rate text, iban text, owner_name text, owner_name_ar text, phone text, tax_number text, vodafone_cash_number text);
alter table public.businesses enable row level security;
create table public.customers (id uuid primary key default gen_random_uuid(), business_id uuid not null references public.businesses(id), name text not null, phone text, email text, created_at timestamptz default now());
alter table public.customers enable row level security;
create table public.invoices (id uuid primary key default gen_random_uuid(), business_id uuid not null references public.businesses(id), customer_id uuid references public.customers(id), invoice_number text not null, currency_code text default 'EGP', subtotal numeric check (subtotal>=0), discount numeric default 0 check (discount>=0), tax numeric default 0 check (tax>=0), total numeric check (total>=0), amount_paid numeric default 0 check (amount_paid>=0), status public.invoice_status default 'draft', notes text, issued_at timestamptz default now(), due_at timestamptz, paid_at timestamptz, created_at timestamptz default now());
alter table public.invoices enable row level security;
create table public.invoice_items (id uuid primary key default gen_random_uuid(), invoice_id uuid not null references public.invoices(id) on delete cascade, description text not null, quantity numeric default 1 check (quantity>0), unit_price numeric check (unit_price>=0), line_total numeric check (line_total>=0), sort_order integer default 0);
alter table public.invoice_items enable row level security;
create table public.expenses (id uuid primary key default gen_random_uuid(), business_id uuid not null references public.businesses(id), category text not null, amount numeric check (amount>0), incurred_at timestamptz default now(), created_at timestamptz default now());
alter table public.expenses enable row level security;
create table public.chat_messages (id uuid primary key default gen_random_uuid(), business_id uuid not null references public.businesses(id), role text check (role in ('user','assistant')), content text, action text, action_data jsonb, created_at timestamptz default now());
alter table public.chat_messages enable row level security;
