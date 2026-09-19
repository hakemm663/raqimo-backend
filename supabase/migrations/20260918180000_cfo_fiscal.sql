-- ═════════════════════════════════════════════════════════════════════
-- CFO layer — fiscal settings + cash-flow forecast  (Intelligence Engine — Phase 6)
--
-- The owner chooses when their finance year starts (month-end close, FP&A).
-- cashflow_forecast() projects the next N days from scheduled installments and
-- outstanding invoice balances — the input to the Cash Flow Hub, burn-rate and
-- receivables intelligence surfaces.
-- ═════════════════════════════════════════════════════════════════════

create table if not exists public.fiscal_settings (
  business_id            uuid primary key references public.businesses(id) on delete cascade,
  fiscal_year_start_month int not null default 1 check (fiscal_year_start_month between 1 and 12),
  monthly_budget         numeric(14,2),
  currency               text not null default 'EGP',
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

drop trigger if exists fiscal_settings_touch on public.fiscal_settings;
create trigger fiscal_settings_touch before update on public.fiscal_settings
  for each row execute function public.touch_updated_at();

alter table public.fiscal_settings enable row level security;
drop policy if exists fiscal_settings_all on public.fiscal_settings;
create policy fiscal_settings_all on public.fiscal_settings
  for all using (public.is_business_member(business_id))
  with check (public.is_business_member(business_id));

-- Expected money-in over the next p_days: scheduled installments first, then
-- the remaining outstanding balance of sent/partial/overdue invoices bucketed
-- by due date (or "undated" when no due date is set).
create or replace function public.cashflow_forecast(p_business_id uuid, p_days int default 90)
returns jsonb language sql stable security definer set search_path = public as $$
  with insts as (
    select ii.due_date, ii.amount
    from public.invoice_installments ii
    where ii.business_id = p_business_id and ii.status in ('pending','overdue')
      and ii.due_date <= current_date + p_days
  ),
  invs as (
    select i.due_date, (i.total - i.amount_paid) as amount
    from public.invoices i
    where i.business_id = p_business_id and i.status in ('sent','partial','overdue')
      and (i.total - i.amount_paid) > 0
      and not exists (select 1 from public.invoice_installments x where x.invoice_id = i.id and x.status in ('pending','overdue'))
  )
  select jsonb_build_object(
    'expected_total', coalesce((select sum(amount) from insts),0) + coalesce((select sum(amount) from invs),0),
    'from_installments', coalesce((select sum(amount) from insts),0),
    'from_open_invoices', coalesce((select sum(amount) from invs),0),
    'overdue_amount', coalesce((select sum(amount) from insts where due_date < current_date),0)
                    + coalesce((select sum(amount) from invs where due_date is not null and due_date < current_date),0)
  );
$$;
revoke all on function public.cashflow_forecast(uuid, int) from public;
grant execute on function public.cashflow_forecast(uuid, int) to authenticated;
