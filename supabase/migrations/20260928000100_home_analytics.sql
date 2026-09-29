-- ═════════════════════════════════════════════════════════════════════
-- Home analytics — the single source of truth for the Home screen.
--
-- Both clients (raqimo-mobile, raqimo-web) previously aggregated KPIs on the
-- client from listInvoices({limit:100}) / listExpenses, so they diverged and
-- capped at 100 rows. These functions move every figure server-side, computed
-- once, pagination-independent, under row level security (SECURITY INVOKER so a
-- caller can only ever see businesses they belong to).
--
-- CANONICAL DEFINITIONS (locked — documented in docs/home-analytics-contract.md):
--   revenue(P)    = Σ total of non-void invoices ISSUED in the period (incl. draft)
--   collected(P)  = Σ total of PAID invoices ISSUED in the period
--                   (paid-invoice basis — matches both clients; NOT Σ payments)
--   expenses(P)   = Σ expense.amount with spent_at in the period
--   net_profit(P) = collected − expenses          (cash-ish / paid-invoice basis)
--   collection_rate(P) = clamp(round(collected/revenue*100), 0, 100)
--   outstanding   = Σ (total − amount_paid) over sent/partial/overdue — the true
--                   remaining balance, point-in-time (NOT period-scoped)
--
-- Anchoring both revenue and collected on issue_date keeps collected ⊆ revenue,
-- so collection_rate can never exceed 100.
-- ═════════════════════════════════════════════════════════════════════

-- KPIs for one period. Returned twice by home_analytics (current + previous) so
-- the API layer can derive a real, signed period-over-period change.
create or replace function public.home_kpis(
  p_business_id uuid,
  p_from date,
  p_to   date
)
returns jsonb
language sql stable security invoker set search_path = public as $$
  with inv as (
    select total, status
      from public.invoices
     where business_id = p_business_id
       and status <> 'void'
       and issue_date between p_from and p_to
  ),
  agg as (
    select
      coalesce(sum(total), 0)                                as revenue,
      coalesce(sum(total) filter (where status = 'paid'), 0) as collected,
      count(*)                                               as invoice_count
      from inv
  ),
  e as (
    select coalesce(sum(amount), 0) as expenses
      from public.expenses
     where business_id = p_business_id
       and spent_at between p_from and p_to
  )
  select jsonb_build_object(
    'revenue',         agg.revenue,
    'collected',       agg.collected,
    'expenses',        e.expenses,
    'net_profit',      agg.collected - e.expenses,
    'invoice_count',   agg.invoice_count,
    'collection_rate', case when agg.revenue > 0
                            then least(100, greatest(0, round(agg.collected / agg.revenue * 100)))
                            else 0 end
  )
  from agg, e;
$$;

-- Everything the Home screen needs, in one round trip: current + previous KPIs,
-- point-in-time outstanding, and a trend series for the income-vs-expense chart.
-- p_granularity is 'day' (month / 30d) or 'month' (quarter / ytd / all).
create or replace function public.home_analytics(
  p_business_id uuid,
  p_from       date,
  p_to         date,
  p_prev_from  date,
  p_prev_to    date,
  p_granularity text default 'day'
)
returns jsonb
language sql stable security invoker set search_path = public as $$
  with outstanding as (
    select coalesce(sum(total - amount_paid), 0) as amt,
           count(*)                              as cnt
      from public.invoices
     where business_id = p_business_id
       and status in ('sent', 'partial', 'overdue')
  ),
  buckets as (
    select d::date as bucket_start,
           (case when p_granularity = 'month'
                 then (d + interval '1 month')::date
                 else (d + interval '1 day')::date end) as bucket_end
      from generate_series(
             case when p_granularity = 'month' then date_trunc('month', p_from)::date else p_from end,
             p_to,
             case when p_granularity = 'month' then interval '1 month' else interval '1 day' end
           ) d
  ),
  trend_rows as (
    select
      case when p_granularity = 'month'
           then to_char(b.bucket_start, 'YYYY-MM-01')
           else to_char(b.bucket_start, 'YYYY-MM-DD') end as bucket,
      -- income = Σ paid-invoice totals by issue_date (so Σ trend.income == collected)
      coalesce((
        select sum(i.total) from public.invoices i
         where i.business_id = p_business_id and i.status = 'paid'
           and i.issue_date >= b.bucket_start and i.issue_date < b.bucket_end
      ), 0) as income,
      coalesce((
        select sum(e.amount) from public.expenses e
         where e.business_id = p_business_id
           and e.spent_at >= b.bucket_start and e.spent_at < b.bucket_end
      ), 0) as expense
      from buckets b
     order by b.bucket_start
  )
  select jsonb_build_object(
    'currency',                  (select default_currency from public.businesses where id = p_business_id),
    'current',                   public.home_kpis(p_business_id, p_from, p_to),
    'previous',                  public.home_kpis(p_business_id, p_prev_from, p_prev_to),
    'outstanding',               (select amt from outstanding),
    'outstanding_invoice_count', (select cnt from outstanding),
    'trend', coalesce(
      (select jsonb_agg(jsonb_build_object('date', bucket, 'income', income, 'expense', expense)) from trend_rows),
      '[]'::jsonb)
  );
$$;

-- ---------------------------------------------------------------------
-- Intelligence: top customers (Step 3 fix — adds oldest_overdue_days so tips
-- can say "owes you the longest"). Additive: existing consumers that read
-- invoiced / outstanding keep working.
-- ---------------------------------------------------------------------
drop function if exists public.top_customers(uuid, date, date, int);
create or replace function public.top_customers(
  p_business_id uuid,
  p_from date default (current_date - interval '90 days')::date,
  p_to   date default current_date,
  p_limit int default 5
)
returns table (customer_id uuid, name text, invoiced numeric, outstanding numeric, oldest_overdue_days int)
language sql stable security invoker set search_path = public as $$
  select c.id,
         c.name,
         coalesce(sum(i.total), 0)                 as invoiced,
         coalesce(sum(i.total - i.amount_paid), 0) as outstanding,
         coalesce(max(
           case when i.status in ('sent', 'partial', 'overdue')
                     and i.due_date is not null and i.due_date < current_date
                then (current_date - i.due_date) end
         ), 0)::int as oldest_overdue_days
    from public.customers c
    join public.invoices  i on i.customer_id = c.id and i.status <> 'void'
   where c.business_id = p_business_id
     and i.issue_date between p_from and p_to
   group by c.id, c.name
   order by invoiced desc
   limit p_limit;
$$;

-- Point-in-time debtors (NOT period-scoped): who owes money right now, ranked by
-- open balance, with how many days their oldest unpaid invoice is overdue.
-- Feeds the "nudge your oldest debtor first" insight.
create or replace function public.top_debtors(
  p_business_id uuid,
  p_limit int default 5
)
returns table (customer_id uuid, name text, outstanding numeric, oldest_overdue_days int, overdue_count int)
language sql stable security invoker set search_path = public as $$
  select c.id,
         c.name,
         coalesce(sum(i.total - i.amount_paid), 0) as outstanding,
         coalesce(max(
           case when i.due_date is not null and i.due_date < current_date
                then (current_date - i.due_date) end
         ), 0)::int as oldest_overdue_days,
         count(*) filter (where i.status = 'overdue')::int as overdue_count
    from public.customers c
    join public.invoices  i on i.customer_id = c.id
   where c.business_id = p_business_id
     and i.status in ('sent', 'partial', 'overdue')
     and (i.total - i.amount_paid) > 0
   group by c.id, c.name
  having coalesce(sum(i.total - i.amount_paid), 0) > 0
   order by outstanding desc
   limit p_limit;
$$;
