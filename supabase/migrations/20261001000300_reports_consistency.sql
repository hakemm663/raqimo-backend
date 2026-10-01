-- ═════════════════════════════════════════════════════════════════════
-- Reports consistency
--
-- The secondary reports (best customers, debtors, receivables aging,
-- expenses by category, cash-flow forecast) predate the canonical analytics
-- definitions in 20261001000100. They summed amounts across currencies,
-- counted drafts as money owed, and used the UTC date instead of the
-- business calendar. Every report now follows the same rules as Home:
--
--   * money is reported in the business's default currency only;
--   * drafts and void invoices are never "invoiced" or "owed";
--   * "today" is the business day (Africa/Cairo), via business_today().
--
-- Also adds collection_speed(): how long customers actually take to pay.
-- All functions are SECURITY INVOKER, so RLS scopes them to the caller.
-- ═════════════════════════════════════════════════════════════════════

create or replace function public.top_customers(
  p_business_id uuid,
  p_from date default (public.business_today() - 90),
  p_to   date default public.business_today(),
  p_limit int default 5
)
returns table (customer_id uuid, name text, invoiced numeric, outstanding numeric, oldest_overdue_days int)
language sql stable security invoker set search_path = public as $$
  select c.id,
         c.name,
         coalesce(sum(i.total), 0) as invoiced,
         coalesce(sum(i.total - i.amount_paid), 0) as outstanding,
         coalesce(max(
           case when i.status in ('sent', 'partial', 'overdue')
                     and i.due_date is not null and i.due_date < public.business_today()
                then (public.business_today() - i.due_date) end
         ), 0)::int as oldest_overdue_days
    from public.customers c
    join public.invoices  i on i.customer_id = c.id
   where c.business_id = p_business_id
     and i.business_id = p_business_id
     and i.status not in ('draft', 'void')
     and i.currency = public.business_currency(p_business_id)
     and i.issue_date between p_from and p_to
   group by c.id, c.name
   order by invoiced desc
   limit greatest(least(p_limit, 50), 1);
$$;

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
           case when i.due_date is not null and i.due_date < public.business_today()
                then (public.business_today() - i.due_date) end
         ), 0)::int as oldest_overdue_days,
         count(*) filter (where i.status = 'overdue')::int as overdue_count
    from public.customers c
    join public.invoices  i on i.customer_id = c.id
   where c.business_id = p_business_id
     and i.business_id = p_business_id
     and i.status in ('sent', 'partial', 'overdue')
     and i.currency = public.business_currency(p_business_id)
     and (i.total - i.amount_paid) > 0
   group by c.id, c.name
  having coalesce(sum(i.total - i.amount_paid), 0) > 0
   order by outstanding desc
   limit greatest(least(p_limit, 50), 1);
$$;

create or replace function public.receivables_aging(p_business_id uuid)
returns table (bucket text, amount numeric, invoice_count bigint)
language sql stable security invoker set search_path = public as $$
  with t as (select public.business_today() as today)
  select case
           when i.due_date is null then 'no_due_date'
           when i.due_date >= t.today then 'not_due'
           when t.today - i.due_date <= 30 then '1_30'
           when t.today - i.due_date <= 60 then '31_60'
           when t.today - i.due_date <= 90 then '61_90'
           else '90_plus'
         end as bucket,
         sum(i.total - i.amount_paid) as amount,
         count(*) as invoice_count
    from public.invoices i, t
   where i.business_id = p_business_id
     and i.status in ('sent', 'partial', 'overdue')
     and i.currency = public.business_currency(p_business_id)
     and (i.total - i.amount_paid) > 0
   group by 1
   order by 1;
$$;

create or replace function public.expenses_by_category(
  p_business_id uuid,
  p_from date default (public.business_today() - 30),
  p_to date default public.business_today()
)
returns table (category text, amount numeric, share numeric)
language sql stable security invoker set search_path = public as $$
  with t as (
    select coalesce(nullif(trim(e.category), ''), 'Other') as category, sum(e.amount) as amount
      from public.expenses e
     where e.business_id = p_business_id
       and e.currency = public.business_currency(p_business_id)
       and e.spent_at between p_from and p_to
     group by 1
  ), tot as (select coalesce(sum(amount), 0) as s from t)
  select t.category,
         t.amount,
         case when tot.s > 0 then round(t.amount / tot.s * 100, 1) else 0 end
    from t, tot
   order by 2 desc;
$$;

create or replace function public.cashflow_forecast(p_business_id uuid, p_days int default 90)
returns jsonb language sql stable security invoker set search_path = public as $$
  with today as (select public.business_today() as d),
  insts as (
    select ii.due_date, ii.amount
      from public.invoice_installments ii
      join public.invoices i on i.id = ii.invoice_id
     where ii.business_id = p_business_id
       and ii.status in ('pending', 'overdue')
       and i.status in ('sent', 'partial', 'overdue')
       and i.currency = public.business_currency(p_business_id)
       and ii.due_date <= (select d from today) + p_days
  ),
  invs as (
    select i.due_date, (i.total - i.amount_paid) as amount
      from public.invoices i
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'overdue')
       and i.currency = public.business_currency(p_business_id)
       and (i.total - i.amount_paid) > 0
       and not exists (
         select 1 from public.invoice_installments x
          where x.invoice_id = i.id and x.status in ('pending', 'overdue'))
  )
  select jsonb_build_object(
    'currency', public.business_currency(p_business_id),
    'expected_total', coalesce((select sum(amount) from insts), 0) + coalesce((select sum(amount) from invs), 0),
    'from_installments', coalesce((select sum(amount) from insts), 0),
    'from_open_invoices', coalesce((select sum(amount) from invs), 0),
    'overdue_amount', coalesce((select sum(amount) from insts where due_date < (select d from today)), 0)
                    + coalesce((select sum(amount) from invs where due_date is not null and due_date < (select d from today)), 0)
  );
$$;

-- How long customers take to pay: for invoices fully paid in the period,
-- the average and median number of days from issue to the final payment,
-- and how many of them were paid by their due date.
create or replace function public.collection_speed(p_business_id uuid, p_from date, p_to date)
returns jsonb
language sql stable security invoker set search_path = public as $$
  with paid as (
    select i.id,
           i.issue_date,
           i.due_date,
           (i.paid_at at time zone 'Africa/Cairo')::date as paid_on
      from public.invoices i
     where i.business_id = p_business_id
       and i.status = 'paid'
       and i.paid_at is not null
       and i.currency = public.business_currency(p_business_id)
       and (i.paid_at at time zone 'Africa/Cairo')::date between p_from and p_to
  ), d as (
    select greatest(paid_on - issue_date, 0) as days,
           (due_date is null or paid_on <= due_date) as on_time
      from paid
  )
  select jsonb_build_object(
    'paid_invoice_count', (select count(*) from d),
    'avg_days', (select round(avg(days)::numeric, 1) from d),
    'median_days', (select percentile_cont(0.5) within group (order by days) from d),
    'on_time_count', (select count(*) from d where on_time)
  );
$$;

revoke all on function public.collection_speed(uuid, date, date) from public, anon;
grant execute on function public.collection_speed(uuid, date, date) to authenticated;
revoke all on function public.top_customers(uuid, date, date, int) from public, anon;
grant execute on function public.top_customers(uuid, date, date, int) to authenticated;
revoke all on function public.top_debtors(uuid, int) from public, anon;
grant execute on function public.top_debtors(uuid, int) to authenticated;
revoke all on function public.receivables_aging(uuid) from public, anon;
grant execute on function public.receivables_aging(uuid) to authenticated;
revoke all on function public.expenses_by_category(uuid, date, date) from public, anon;
grant execute on function public.expenses_by_category(uuid, date, date) to authenticated;
revoke all on function public.cashflow_forecast(uuid, int) from public, anon;
grant execute on function public.cashflow_forecast(uuid, int) to authenticated;
