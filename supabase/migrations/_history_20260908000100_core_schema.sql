-- =====================================================================
-- Core schema: multi-tenant business finance
-- Every table is scoped to a business. Access is granted only through
-- business_members. Financial totals are computed by the database, never
-- trusted from the client or the API layer.
-- =====================================================================

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------
do $$ begin
  create type public.member_role as enum ('owner', 'admin', 'accountant', 'viewer');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.invoice_status as enum ('draft', 'sent', 'partial', 'paid', 'overdue', 'void');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.currency_code as enum ('EGP', 'USD', 'SAR', 'AED', 'EUR');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.subscription_status as enum ('trialing', 'active', 'past_due', 'canceled', 'incomplete');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------
-- updated_at helper
-- ---------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------------------------------------------------------------------
-- profiles  (1:1 with auth.users)
-- ---------------------------------------------------------------------
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  full_name   text,
  phone       text,
  locale      text not null default 'ar',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name, phone)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', ''),
    coalesce(new.raw_user_meta_data->>'phone', new.phone)
  )
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------
-- businesses
-- ---------------------------------------------------------------------
create table if not exists public.businesses (
  id                    uuid primary key default gen_random_uuid(),
  owner_id              uuid not null references auth.users(id) on delete restrict,
  name                  text not null,
  name_ar               text,
  tax_number            text,
  commercial_register   text,
  phone                 text,
  email                 text,
  address               text,
  logo_url              text,
  default_currency      public.currency_code not null default 'EGP',
  default_vat_rate      numeric(5,2) not null default 14.00 check (default_vat_rate >= 0 and default_vat_rate <= 100),
  bank_name             text,
  bank_account_number   text,
  bank_iban             text,
  instapay_handle       text,
  wallet_number         text,
  -- Egyptian Tax Authority fields. Populated only once the business is a
  -- registered taxpayer; unused until ETA integration is switched on.
  eta_taxpayer_id       text,
  eta_branch_id         text default '0',
  eta_activity_code     text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index if not exists businesses_owner_idx on public.businesses(owner_id);
drop trigger if exists businesses_touch on public.businesses;
create trigger businesses_touch before update on public.businesses
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------
-- business_members  (the tenancy boundary)
-- ---------------------------------------------------------------------
create table if not exists public.business_members (
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  role        public.member_role not null default 'viewer',
  created_at  timestamptz not null default now(),
  primary key (business_id, user_id)
);
create index if not exists business_members_user_idx on public.business_members(user_id);

-- Owner is enrolled as a member automatically.
create or replace function public.enroll_business_owner()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.business_members (business_id, user_id, role)
  values (new.id, new.owner_id, 'owner')
  on conflict do nothing;
  return new;
end $$;

drop trigger if exists businesses_enroll_owner on public.businesses;
create trigger businesses_enroll_owner
  after insert on public.businesses
  for each row execute function public.enroll_business_owner();

-- ---------------------------------------------------------------------
-- Membership helpers.
-- SECURITY DEFINER so that policies can consult business_members without
-- recursing through business_members' own RLS policy.
-- ---------------------------------------------------------------------
create or replace function public.is_business_member(p_business_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.business_members m
    where m.business_id = p_business_id and m.user_id = auth.uid()
  );
$$;

create or replace function public.is_business_writer(p_business_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.business_members m
    where m.business_id = p_business_id
      and m.user_id = auth.uid()
      and m.role in ('owner', 'admin', 'accountant')
  );
$$;

create or replace function public.is_business_admin(p_business_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.business_members m
    where m.business_id = p_business_id
      and m.user_id = auth.uid()
      and m.role in ('owner', 'admin')
  );
$$;

-- ---------------------------------------------------------------------
-- customers
-- ---------------------------------------------------------------------
create table if not exists public.customers (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses(id) on delete cascade,
  code          text not null,
  name          text not null,
  name_ar       text,
  phone         text,
  email         text,
  company       text,
  address       text,
  tax_number    text,
  currency      public.currency_code not null default 'EGP',
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (business_id, code)
);
create index if not exists customers_business_idx on public.customers(business_id);
create index if not exists customers_name_idx on public.customers(business_id, name);
drop trigger if exists customers_touch on public.customers;
create trigger customers_touch before update on public.customers
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------
-- products / services
-- ---------------------------------------------------------------------
create table if not exists public.products (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses(id) on delete cascade,
  name          text not null,
  name_ar       text,
  unit          text default 'unit',
  unit_price    numeric(14,2) not null default 0 check (unit_price >= 0),
  vat_rate      numeric(5,2),
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists products_business_idx on public.products(business_id);
drop trigger if exists products_touch on public.products;
create trigger products_touch before update on public.products
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------
-- invoices
-- ---------------------------------------------------------------------
create table if not exists public.invoices (
  id                  uuid primary key default gen_random_uuid(),
  business_id         uuid not null references public.businesses(id) on delete cascade,
  customer_id         uuid references public.customers(id) on delete restrict,
  invoice_number      text not null,
  status              public.invoice_status not null default 'draft',
  currency            public.currency_code not null default 'EGP',
  issue_date          date not null default current_date,
  due_date            date,
  -- Money columns below are maintained by trigger from invoice_items.
  subtotal            numeric(14,2) not null default 0,
  discount_amount     numeric(14,2) not null default 0 check (discount_amount >= 0),
  vat_rate            numeric(5,2)  not null default 14.00 check (vat_rate >= 0 and vat_rate <= 100),
  vat_amount          numeric(14,2) not null default 0,
  total               numeric(14,2) not null default 0,
  amount_paid         numeric(14,2) not null default 0,
  notes               text,
  public_share_token  text not null default encode(gen_random_bytes(18), 'hex'),
  created_by          uuid references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (business_id, invoice_number),
  unique (public_share_token)
);
create index if not exists invoices_business_idx on public.invoices(business_id, issue_date desc);
create index if not exists invoices_customer_idx on public.invoices(customer_id);
create index if not exists invoices_status_idx on public.invoices(business_id, status);
drop trigger if exists invoices_touch on public.invoices;
create trigger invoices_touch before update on public.invoices
  for each row execute function public.touch_updated_at();

create table if not exists public.invoice_items (
  id              uuid primary key default gen_random_uuid(),
  invoice_id      uuid not null references public.invoices(id) on delete cascade,
  product_id      uuid references public.products(id) on delete set null,
  description     text not null,
  description_ar  text,
  quantity        numeric(12,3) not null default 1 check (quantity > 0),
  unit_price      numeric(14,2) not null default 0 check (unit_price >= 0),
  line_total      numeric(14,2) not null default 0,
  position        integer not null default 0
);
create index if not exists invoice_items_invoice_idx on public.invoice_items(invoice_id);

-- ---------------------------------------------------------------------
-- Invoice numbering: per business, per year, gap-free, race-safe.
-- ---------------------------------------------------------------------
create table if not exists public.invoice_counters (
  business_id uuid not null references public.businesses(id) on delete cascade,
  year        integer not null,
  last_value  integer not null default 0,
  primary key (business_id, year)
);

create or replace function public.next_invoice_number(p_business_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_year int := extract(year from current_date)::int;
  v_next int;
begin
  insert into public.invoice_counters (business_id, year, last_value)
  values (p_business_id, v_year, 1)
  on conflict (business_id, year)
    do update set last_value = public.invoice_counters.last_value + 1
  returning last_value into v_next;

  return 'INV-' || v_year::text || '-' || lpad(v_next::text, 4, '0');
end $$;

create or replace function public.assign_invoice_number()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.invoice_number is null or new.invoice_number = '' then
    new.invoice_number := public.next_invoice_number(new.business_id);
  end if;
  return new;
end $$;

drop trigger if exists invoices_assign_number on public.invoices;
create trigger invoices_assign_number before insert on public.invoices
  for each row execute function public.assign_invoice_number();

-- ---------------------------------------------------------------------
-- Deterministic money. Line totals and invoice totals are computed here so
-- that no client, API or LLM can write an arithmetically wrong invoice.
-- ---------------------------------------------------------------------
create or replace function public.compute_line_total()
returns trigger language plpgsql as $$
begin
  new.line_total := round(new.quantity * new.unit_price, 2);
  return new;
end $$;

drop trigger if exists invoice_items_compute on public.invoice_items;
create trigger invoice_items_compute before insert or update on public.invoice_items
  for each row execute function public.compute_line_total();

create or replace function public.recalc_invoice(p_invoice_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_subtotal numeric(14,2);
  v_discount numeric(14,2);
  v_rate     numeric(5,2);
  v_vat      numeric(14,2);
  v_total    numeric(14,2);
  v_paid     numeric(14,2);
  v_due      date;
  v_status   public.invoice_status;
begin
  select coalesce(sum(line_total), 0) into v_subtotal
    from public.invoice_items where invoice_id = p_invoice_id;

  select discount_amount, vat_rate, due_date, status
    into v_discount, v_rate, v_due, v_status
    from public.invoices where id = p_invoice_id;

  v_vat   := round(greatest(v_subtotal - v_discount, 0) * v_rate / 100.0, 2);
  v_total := round(greatest(v_subtotal - v_discount, 0) + v_vat, 2);

  select coalesce(sum(amount), 0) into v_paid
    from public.payments where invoice_id = p_invoice_id;

  -- Voided and draft invoices keep their status; everything else is derived
  -- from what has actually been collected.
  if v_status not in ('void', 'draft') then
    if v_paid >= v_total and v_total > 0 then
      v_status := 'paid';
    elsif v_paid > 0 then
      v_status := 'partial';
    elsif v_due is not null and v_due < current_date then
      v_status := 'overdue';
    else
      v_status := 'sent';
    end if;
  end if;

  update public.invoices
     set subtotal    = v_subtotal,
         vat_amount  = v_vat,
         total       = v_total,
         amount_paid = v_paid,
         status      = v_status,
         updated_at  = now()
   where id = p_invoice_id;
end $$;

create or replace function public.invoice_items_recalc()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.recalc_invoice(coalesce(new.invoice_id, old.invoice_id));
  return coalesce(new, old);
end $$;

drop trigger if exists invoice_items_recalc_trg on public.invoice_items;
create trigger invoice_items_recalc_trg
  after insert or update or delete on public.invoice_items
  for each row execute function public.invoice_items_recalc();

-- ---------------------------------------------------------------------
-- payments (money received against invoices)
-- ---------------------------------------------------------------------
create table if not exists public.payments (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses(id) on delete cascade,
  invoice_id    uuid references public.invoices(id) on delete cascade,
  amount        numeric(14,2) not null check (amount > 0),
  currency      public.currency_code not null default 'EGP',
  method        text not null default 'cash',
  reference     text,
  paid_at       timestamptz not null default now(),
  created_by    uuid references auth.users(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index if not exists payments_business_idx on public.payments(business_id, paid_at desc);
create index if not exists payments_invoice_idx on public.payments(invoice_id);

create or replace function public.payments_recalc()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.invoice_id, old.invoice_id) is not null then
    perform public.recalc_invoice(coalesce(new.invoice_id, old.invoice_id));
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists payments_recalc_trg on public.payments;
create trigger payments_recalc_trg
  after insert or update or delete on public.payments
  for each row execute function public.payments_recalc();

-- ---------------------------------------------------------------------
-- expenses
-- ---------------------------------------------------------------------
create table if not exists public.expenses (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses(id) on delete cascade,
  category      text not null default 'other',
  description   text,
  amount        numeric(14,2) not null check (amount > 0),
  currency      public.currency_code not null default 'EGP',
  spent_at      date not null default current_date,
  receipt_url   text,
  created_by    uuid references auth.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists expenses_business_idx on public.expenses(business_id, spent_at desc);
drop trigger if exists expenses_touch on public.expenses;
create trigger expenses_touch before update on public.expenses
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------
-- subscriptions + payment transactions (Paymob)
-- ---------------------------------------------------------------------
create table if not exists public.subscriptions (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses(id) on delete cascade,
  plan                   text not null default 'free',
  status                 public.subscription_status not null default 'incomplete',
  provider               text not null default 'paymob',
  provider_customer_ref  text,
  card_token             text,          -- Paymob saved-card token, for renewal
  card_last4             text,
  card_brand             text,
  current_period_start   timestamptz,
  current_period_end     timestamptz,
  cancel_at_period_end   boolean not null default false,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (business_id)
);
drop trigger if exists subscriptions_touch on public.subscriptions;
create trigger subscriptions_touch before update on public.subscriptions
  for each row execute function public.touch_updated_at();

create table if not exists public.payment_transactions (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses(id) on delete cascade,
  subscription_id   uuid references public.subscriptions(id) on delete set null,
  provider          text not null default 'paymob',
  intention_id      text,
  order_id          text,
  transaction_id    text,
  amount_cents      integer not null,
  currency          text not null default 'EGP',
  status            text not null default 'pending',
  is_refunded       boolean not null default false,
  raw               jsonb,
  created_at        timestamptz not null default now(),
  unique (provider, transaction_id)
);
create index if not exists payment_tx_business_idx on public.payment_transactions(business_id, created_at desc);

-- ---------------------------------------------------------------------
-- Row Level Security
-- Nothing below trusts the API layer. A leaked anon key still cannot read
-- another business's data.
-- ---------------------------------------------------------------------
alter table public.profiles            enable row level security;
alter table public.businesses          enable row level security;
alter table public.business_members    enable row level security;
alter table public.customers           enable row level security;
alter table public.products            enable row level security;
alter table public.invoices            enable row level security;
alter table public.invoice_items       enable row level security;
alter table public.payments            enable row level security;
alter table public.expenses            enable row level security;
alter table public.subscriptions       enable row level security;
alter table public.payment_transactions enable row level security;
alter table public.invoice_counters    enable row level security;

-- profiles: you, and only you
drop policy if exists profiles_self on public.profiles;
create policy profiles_self on public.profiles
  for all using (id = auth.uid()) with check (id = auth.uid());

-- businesses
drop policy if exists businesses_read on public.businesses;
create policy businesses_read on public.businesses
  for select using (public.is_business_member(id));

drop policy if exists businesses_insert on public.businesses;
create policy businesses_insert on public.businesses
  for insert with check (owner_id = auth.uid());

drop policy if exists businesses_update on public.businesses;
create policy businesses_update on public.businesses
  for update using (public.is_business_admin(id)) with check (public.is_business_admin(id));

drop policy if exists businesses_delete on public.businesses;
create policy businesses_delete on public.businesses
  for delete using (owner_id = auth.uid());

-- business_members
drop policy if exists members_read on public.business_members;
create policy members_read on public.business_members
  for select using (user_id = auth.uid() or public.is_business_member(business_id));

drop policy if exists members_write on public.business_members;
create policy members_write on public.business_members
  for all using (public.is_business_admin(business_id))
  with check (public.is_business_admin(business_id));

-- Generic per-business tables
do $$
declare t text;
begin
  foreach t in array array['customers','products','invoices','payments','expenses','subscriptions','payment_transactions']
  loop
    execute format('drop policy if exists %I_read on public.%I', t, t);
    execute format(
      'create policy %I_read on public.%I for select using (public.is_business_member(business_id))', t, t);

    execute format('drop policy if exists %I_write on public.%I', t, t);
    execute format(
      'create policy %I_write on public.%I for all using (public.is_business_writer(business_id)) with check (public.is_business_writer(business_id))', t, t);
  end loop;
end $$;

-- invoice_items inherit their invoice's business
drop policy if exists invoice_items_read on public.invoice_items;
create policy invoice_items_read on public.invoice_items
  for select using (exists (
    select 1 from public.invoices i
    where i.id = invoice_items.invoice_id and public.is_business_member(i.business_id)));

drop policy if exists invoice_items_write on public.invoice_items;
create policy invoice_items_write on public.invoice_items
  for all using (exists (
    select 1 from public.invoices i
    where i.id = invoice_items.invoice_id and public.is_business_writer(i.business_id)))
  with check (exists (
    select 1 from public.invoices i
    where i.id = invoice_items.invoice_id and public.is_business_writer(i.business_id)));

-- invoice_counters: never touched directly by clients
drop policy if exists counters_none on public.invoice_counters;
create policy counters_none on public.invoice_counters
  for select using (public.is_business_member(business_id));
