-- Phase C4: Profit & Loss, VAT with input tax, ETA readiness check.
-- New: expenses.vat_amount; profit_loss RPC; eta_readiness RPC; vat_summary enhanced.

-- ─── 1. expenses.vat_amount ─────────────────────────────────────────
alter table public.expenses
  add column if not exists vat_amount numeric default 0 check (vat_amount >= 0);

-- ─── 2. vat_summary — enhanced with input VAT from expenses ─────────
create or replace function public.vat_summary(
  p_business_id uuid,
  p_from date default (date_trunc('quarter', public.business_today())::date),
  p_to   date default public.business_today()
)
returns jsonb
language sql stable security invoker
set search_path = public
as $$
  with
    ccy   as (select public.business_currency(p_business_id) as cc),
    sales as (
      select
        coalesce(sum(vat_amount),              0) as output_vat,
        coalesce(sum(subtotal - discount_amount), 0) as taxable_base,
        count(*) as invoice_count
      from public.invoices
      where business_id = p_business_id
        and status in ('sent', 'partial', 'paid', 'overdue')
        and currency = (select cc from ccy)
        and issue_date between p_from and p_to
    ),
    buys as (
      select coalesce(sum(vat_amount), 0) as input_vat
      from public.expenses
      where business_id = p_business_id
        and currency = (select cc from ccy)
        and spent_at between p_from and p_to
    )
  select jsonb_build_object(
    'period',         jsonb_build_object('from', p_from, 'to', p_to),
    'output_vat',     s.output_vat,
    'input_vat',      b.input_vat,
    'net_vat',        s.output_vat - b.input_vat,
    'taxable_base',   s.taxable_base,
    'invoice_count',  s.invoice_count,
    'currency',       (select cc from ccy)
  )
  from sales s, buys b;
$$;
revoke all on function public.vat_summary(uuid, date, date) from public, anon;
grant execute on function public.vat_summary(uuid, date, date) to authenticated, service_role;

-- ─── 3. profit_loss(business_id, from, to) ──────────────────────────
-- Full income-statement view for the period (business currency only).
-- Revenue:  Σ subtotal on issued invoices (sent/partial/paid/overdue).
-- Expenses: Σ amount by category.
-- operating_profit = net_revenue − expenses  (no COGS until Phase D stock).
create or replace function public.profit_loss(
  p_business_id uuid,
  p_from date,
  p_to   date
)
returns jsonb
language sql stable security invoker
set search_path = public
as $$
  with
    ccy as (select public.business_currency(p_business_id) as cc),
    rev as (
      select
        coalesce(sum(subtotal),              0) as gross,
        coalesce(sum(discount_amount),       0) as discounts,
        coalesce(sum(vat_amount),            0) as vat_collected,
        count(*)                               as invoice_count
      from public.invoices
      where business_id = p_business_id
        and status in ('sent', 'partial', 'paid', 'overdue')
        and currency = (select cc from ccy)
        and issue_date between p_from and p_to
    ),
    exp_cat as (
      select
        category,
        coalesce(sum(amount), 0) as amount
      from public.expenses
      where business_id = p_business_id
        and currency = (select cc from ccy)
        and spent_at between p_from and p_to
      group by category
    ),
    exp_tot as (select coalesce(sum(amount), 0) as total from exp_cat)
  select jsonb_build_object(
    'period',   jsonb_build_object('from', p_from, 'to', p_to),
    'currency', (select cc from ccy),
    'revenue', jsonb_build_object(
      'gross',         r.gross,
      'discounts',     r.discounts,
      'net',           r.gross - r.discounts,
      'vat_collected', r.vat_collected,
      'invoice_count', r.invoice_count
    ),
    'expenses', jsonb_build_object(
      'total',       e.total,
      'by_category', coalesce((
        select jsonb_agg(jsonb_build_object(
          'category', ec.category,
          'amount',   ec.amount,
          'share',    case when e.total > 0
                       then round(ec.amount / e.total * 100, 1)
                       else 0 end
        ) order by ec.amount desc)
        from exp_cat ec
      ), '[]'::jsonb)
    ),
    'operating_profit', (r.gross - r.discounts) - e.total,
    'net_cash_flow',    (r.gross - r.discounts) - e.total
  )
  from rev r, exp_tot e;
$$;
revoke all on function public.profit_loss(uuid, date, date) from public, anon;
grant execute on function public.profit_loss(uuid, date, date) to authenticated, service_role;

-- ─── 4. eta_readiness(business_id) ──────────────────────────────────
-- Checks whether the business is ready to submit e-invoices to ETA (Egypt):
--   • tax profile fields (eta_taxpayer_id, eta_branch_id, eta_activity_code, tax_number)
--   • default_currency = EGP (required by ITIDA)
--   • invoice stats: how many recent non-draft invoices have VAT / buyer tax IDs / EGP currency
create or replace function public.eta_readiness(p_business_id uuid)
returns jsonb
language sql stable security invoker
set search_path = public
as $$
  with
    biz as (
      select
        eta_taxpayer_id, eta_branch_id, eta_activity_code,
        tax_number, default_currency
      from public.businesses
      where id = p_business_id
    ),
    inv_stats as (
      select
        count(*)                                                              as total,
        count(*) filter (where vat_rate > 0)                                 as with_vat,
        count(*) filter (
          where customer_id in (
            select id from public.customers
            where tax_number is not null and tax_number <> ''
          )
        )                                                                      as with_buyer_tax,
        count(*) filter (where currency = 'EGP')                             as currency_egp
      from public.invoices
      where business_id = p_business_id
        and status not in ('draft', 'void')
        and issue_date >= current_date - interval '12 months'
    ),
    missing as (
      select coalesce(jsonb_agg(f), '[]'::jsonb) as arr
      from (
        select 'eta_taxpayer_id'  as field, 'ETA Taxpayer ID'                   as label
          from biz where eta_taxpayer_id  is null or eta_taxpayer_id  = ''
        union all
        select 'eta_branch_id',             'Branch ID'
          from biz where eta_branch_id    is null or eta_branch_id    = ''
        union all
        select 'eta_activity_code',         'Activity Code'
          from biz where eta_activity_code is null or eta_activity_code = ''
        union all
        select 'tax_number',                'Business Tax Registration Number'
          from biz where tax_number       is null or tax_number       = ''
        union all
        select 'default_currency',          'Default currency must be EGP'
          from biz where default_currency <> 'EGP' or default_currency is null
      ) f
    )
  select jsonb_build_object(
    'ready', (
      b.eta_taxpayer_id  is not null and b.eta_taxpayer_id  <> ''
      and b.eta_branch_id    is not null and b.eta_branch_id    <> ''
      and b.eta_activity_code is not null and b.eta_activity_code <> ''
      and b.tax_number       is not null and b.tax_number       <> ''
      and b.default_currency = 'EGP'
      and m.arr = '[]'::jsonb
    ),
    'missing_fields', m.arr,
    'invoice_stats', jsonb_build_object(
      'total',          s.total,
      'with_vat',       s.with_vat,
      'with_buyer_tax', s.with_buyer_tax,
      'currency_egp',   s.currency_egp
    )
  )
  from biz b, inv_stats s, missing m;
$$;
revoke all on function public.eta_readiness(uuid) from public, anon;
grant execute on function public.eta_readiness(uuid) to authenticated, service_role;
