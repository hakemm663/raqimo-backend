-- ═════════════════════════════════════════════════════════════════════
-- Payment methods + installments  (Intelligence Engine — Phase 3)
--
-- 1. Structured "how was this paid" — cash / instapay / wallet / bank / card…
-- 2. Installments: when a customer pays part now and the rest on a future date,
--    the remainder is scheduled so the backend can remind both sides and mark
--    it overdue. The invoice's amount_paid/status stay driven by the existing
--    payments trigger — installments only track the *promise* of future money.
-- ═════════════════════════════════════════════════════════════════════

do $$ begin
  create type public.payment_method as enum
    ('cash','instapay','mobile_wallet','bank_transfer','card','cheque','other');
exception when duplicate_object then null; end $$;

-- Convert payments.method (free text, mixed case) → enum, mapping known values.
do $$
begin
  if (select data_type from information_schema.columns
      where table_schema='public' and table_name='payments' and column_name='method') = 'text' then
    alter table public.payments alter column method drop default;
    alter table public.payments
      alter column method type public.payment_method
      using (case lower(coalesce(method,'cash'))
        when 'cash' then 'cash'
        when 'instapay' then 'instapay'
        when 'mobile_wallet' then 'mobile_wallet'
        when 'wallet' then 'mobile_wallet'
        when 'vodafone_cash' then 'mobile_wallet'
        when 'bank_transfer' then 'bank_transfer'
        when 'bank' then 'bank_transfer'
        when 'transfer' then 'bank_transfer'
        when 'card' then 'card'
        when 'cheque' then 'cheque'
        when 'check' then 'cheque'
        else 'other' end::public.payment_method);
    alter table public.payments alter column method set default 'cash';
  end if;
end $$;

-- ─── Scheduled remainders / installments ──────────────────────────────
do $$ begin
  create type public.installment_status as enum ('pending','paid','overdue','cancelled');
exception when duplicate_object then null; end $$;

create table if not exists public.invoice_installments (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses(id) on delete cascade,
  invoice_id      uuid not null references public.invoices(id) on delete cascade,
  seq             int  not null default 1,
  due_date        date not null,
  amount          numeric(14,2) not null check (amount > 0),
  status          public.installment_status not null default 'pending',
  paid_payment_id uuid references public.payments(id) on delete set null,
  note            text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists invoice_installments_invoice_idx  on public.invoice_installments(invoice_id, due_date);
create index if not exists invoice_installments_due_idx      on public.invoice_installments(business_id, status, due_date);

drop trigger if exists invoice_installments_touch on public.invoice_installments;
create trigger invoice_installments_touch before update on public.invoice_installments
  for each row execute function public.touch_updated_at();

alter table public.invoice_installments enable row level security;

drop policy if exists invoice_installments_all on public.invoice_installments;
create policy invoice_installments_all on public.invoice_installments
  for all using (public.is_business_member(business_id))
  with check (public.is_business_member(business_id));

-- Flip pending → overdue once the due date has passed. Called by the daily job.
create or replace function public.mark_overdue_installments()
returns int language plpgsql security definer set search_path = public as $$
declare v_count int;
begin
  update public.invoice_installments
     set status = 'overdue', updated_at = now()
   where status = 'pending' and due_date < current_date;
  get diagnostics v_count = row_count;
  return v_count;
end; $$;
