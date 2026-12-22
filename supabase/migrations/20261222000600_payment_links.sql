-- Raqimo autonomous agent — 5/7: payment_links.
-- Problem: when a lead was ready to buy, nobody could send them a way to pay.
-- A payment link is a Paymob checkout for ONE invoice (payment_transactions is the
-- platform's own subscription billing — not reused). The backend creates the
-- Paymob intention, stores the link here, the AI/owner sends it, and the Paymob
-- webhook marks it paid (then records the invoice payment as usual).
--   mode = 'test' by default; live links need live Paymob keys AND an explicit
--   'live' value from the backend.
-- ADDITIVE ONLY. Idempotent. Never applied by the agent team — owner approves.
--
-- Access: the people who handle money and sales — owner/admin/accountant/sales —
-- read and write. Staff, viewers, couriers and cashiers do not.

create table if not exists public.payment_links (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  deal_id uuid references public.deals(id) on delete set null,
  customer_id uuid references public.customers(id) on delete set null,
  provider text not null default 'paymob',
  mode text not null default 'test',
  amount_cents int not null,
  currency text not null default 'EGP',
  status text not null default 'created',
  url text,
  provider_ref text,
  provider_order_id text,
  expires_at timestamptz,
  sent_at timestamptz,
  sent_via text,
  paid_at timestamptz,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $$ begin
  alter table public.payment_links add constraint payment_links_provider_chk check (provider in ('paymob'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.payment_links add constraint payment_links_mode_chk check (mode in ('test','live'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.payment_links add constraint payment_links_status_chk
    check (status in ('created','sent','paid','expired','cancelled','failed'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.payment_links add constraint payment_links_amount_chk check (amount_cents > 0 and amount_cents <= 2000000000);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.payment_links add constraint payment_links_currency_chk check (currency ~ '^[A-Z]{3}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.payment_links add constraint payment_links_url_chk
    check (url is null or (length(url) <= 2048 and url ~* '^https://'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.payment_links add constraint payment_links_sent_via_chk
    check (sent_via is null or sent_via in ('whatsapp','messenger','instagram','email','sms','copy'));
exception when duplicate_object then null; end $$;

create index if not exists payment_links_business_idx on public.payment_links (business_id, status, created_at desc);
create index if not exists payment_links_invoice_idx on public.payment_links (invoice_id);
create index if not exists payment_links_deal_idx on public.payment_links (deal_id) where deal_id is not null;
create unique index if not exists payment_links_provider_ref_uq on public.payment_links (provider, provider_ref)
  where provider_ref is not null;
create index if not exists payment_links_provider_order_idx on public.payment_links (provider, provider_order_id)
  where provider_order_id is not null;

-- Invoice / deal / customer must be in the link's business; paid links stay paid.
create or replace function public.os_payment_link_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.status = 'paid' and auth.uid() is not null then
      raise exception 'A paid link is part of the money trail and cannot be deleted.' using errcode = 'P0001', hint = 'payment_link_paid';
    end if;
    return old;
  end if;
  if not public.os_same_business('public.invoices'::regclass, new.invoice_id, new.business_id) then
    perform public.os_reject_cross_business('invoice');
  end if;
  if not public.os_same_business('public.deals'::regclass, new.deal_id, new.business_id) then
    perform public.os_reject_cross_business('deal');
  end if;
  if not public.os_same_business('public.customers'::regclass, new.customer_id, new.business_id) then
    perform public.os_reject_cross_business('customer');
  end if;
  if tg_op = 'UPDATE' then
    if new.business_id <> old.business_id or new.invoice_id <> old.invoice_id then
      raise exception 'A payment link cannot move to another invoice.' using errcode = 'P0001', hint = 'payment_link_locked';
    end if;
    if old.status = 'paid' and new.status <> 'paid' then
      raise exception 'This link is already paid.' using errcode = 'P0001', hint = 'payment_link_paid';
    end if;
    -- Amount, provider refs and mode are set once by the backend (service role).
    if auth.uid() is not null and (new.amount_cents <> old.amount_cents or new.mode <> old.mode
        or new.provider_ref is distinct from old.provider_ref or new.provider_order_id is distinct from old.provider_order_id
        or new.url is distinct from old.url or new.paid_at is distinct from old.paid_at
        or (new.status = 'paid' and old.status <> 'paid')) then
      raise exception 'These payment link fields are managed by Raqimo.' using errcode = 'P0001', hint = 'payment_link_locked';
    end if;
    new.updated_at := now();
  elsif auth.uid() is not null and (new.status = 'paid' or new.paid_at is not null) then
    raise exception 'A payment link is marked paid only by the payment provider.' using errcode = 'P0001', hint = 'payment_link_locked';
  end if;
  if new.status = 'paid' and new.paid_at is null then new.paid_at := now(); end if;
  return new;
end $$;
revoke all on function public.os_payment_link_guard() from public, anon, authenticated;

drop trigger if exists payment_links_guard on public.payment_links;
create trigger payment_links_guard before insert or update or delete on public.payment_links
  for each row execute function public.os_payment_link_guard();

alter table public.payment_links enable row level security;
drop policy if exists payment_links_read on public.payment_links;
create policy payment_links_read on public.payment_links for select to authenticated
  using (public.has_business_role(business_id, array['owner','admin','accountant','sales']));
-- Signed-in users only read links; the backend (service role) creates them and marks them paid (A9).
drop policy if exists payment_links_write on public.payment_links;

revoke insert, update, delete on public.payment_links from authenticated;
grant select on public.payment_links to authenticated;
grant all on public.payment_links to service_role;
revoke all on public.payment_links from anon;

comment on table public.payment_links is
  'Paymob checkout links for one invoice each (test mode by default). Marked paid only by the provider webhook (service role).';
