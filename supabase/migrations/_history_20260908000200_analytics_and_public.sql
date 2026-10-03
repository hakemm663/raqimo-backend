-- =====================================================================
-- Deterministic financial aggregates.
--
-- These are the ONLY source of numbers for dashboards, reports and the AI
-- accountant. The language model is never asked to compute money; it is
-- handed the output of these functions and asked to phrase it.
--
-- All functions run SECURITY INVOKER, so row level security applies and a
-- caller can only ever aggregate businesses they belong to.
-- =====================================================================

create or replace function public.business_summary(
  p_business_id uuid,
  p_from date default (current_date - interval '30 days')::date,
  p_to   date default current_date
)
returns jsonb
language sql stable security invoker set search_path = public as $$
  with inv as (
    select * from public.invoices
     where business_id = p_business_id
       and status <> 'void'
       and issue_date between p_from and p_to
  ),
  pay as (
    select * from public.payments
     where business_id = p_business_id
       and paid_at::date between p_from and p_to
  ),
  exp as (
    select * from public.expenses
     where business_id = p_business_id
       and spent_at between p_from and p_to
  ),
  outstanding as (
    select coalesce(sum(total - amount_paid), 0) as amt
      from public.invoices
     where business_id = p_business_id
       and status in ('sent', 'partial', 'overdue')
  ),
  paid_speed as (
    -- date - date yields an integer number of days in Postgres
    select avg((p.paid_at::date - i.issue_date)::numeric) as days
      from public.invoices i
      join public.payments p on p.invoice_id = i.id
     where i.business_id = p_business_id
       and i.status = 'paid'
       and i.issue_date between p_from and p_to
  )
  select jsonb_build_object(
    'period',            jsonb_build_object('from', p_from, 'to', p_to),
    'currency',          (select default_currency from public.businesses where id = p_business_id),
    'revenue',           (select coalesce(sum(total), 0)  from inv),
    'collected',         (select coalesce(sum(amount), 0) from pay),
    'expenses',          (select coalesce(sum(amount), 0) from exp),
    'net_profit',        (select coalesce(sum(amount), 0) from pay) - (select coalesce(sum(amount), 0) from exp),
    'outstanding',       (select amt from outstanding),
    'invoice_count',     (select count(*) from inv),
    'collection_rate',   case when (select coalesce(sum(total), 0) from inv) > 0
                              then round((select coalesce(sum(amount), 0) from pay)
                                        / (select sum(total) from inv) * 100, 1)
                              else 0 end,
    'avg_days_to_paid',  round(coalesce((select days from paid_speed), 0)::numeric, 1)
  );
$$;

create or replace function public.revenue_series(
  p_business_id uuid,
  p_from date default (current_date - interval '30 days')::date,
  p_to   date default current_date
)
returns table (day date, income numeric, expense numeric)
language sql stable security invoker set search_path = public as $$
  select d::date as day,
         coalesce((select sum(p.amount) from public.payments p
                    where p.business_id = p_business_id and p.paid_at::date = d::date), 0) as income,
         coalesce((select sum(e.amount) from public.expenses e
                    where e.business_id = p_business_id and e.spent_at = d::date), 0) as expense
    from generate_series(p_from, p_to, interval '1 day') d
   order by d;
$$;

create or replace function public.top_customers(
  p_business_id uuid,
  p_from date default (current_date - interval '90 days')::date,
  p_to   date default current_date,
  p_limit int default 5
)
returns table (customer_id uuid, name text, invoiced numeric, outstanding numeric)
language sql stable security invoker set search_path = public as $$
  select c.id,
         c.name,
         coalesce(sum(i.total), 0)                     as invoiced,
         coalesce(sum(i.total - i.amount_paid), 0)     as outstanding
    from public.customers c
    join public.invoices  i on i.customer_id = c.id and i.status <> 'void'
   where c.business_id = p_business_id
     and i.issue_date between p_from and p_to
   group by c.id, c.name
   order by invoiced desc
   limit p_limit;
$$;

create or replace function public.expenses_by_category(
  p_business_id uuid,
  p_from date default (current_date - interval '30 days')::date,
  p_to   date default current_date
)
returns table (category text, amount numeric, share numeric)
language sql stable security invoker set search_path = public as $$
  with t as (
    select category, sum(amount) as amount
      from public.expenses
     where business_id = p_business_id and spent_at between p_from and p_to
     group by category
  ), total as (select coalesce(sum(amount), 0) as s from t)
  select t.category,
         t.amount,
         case when (select s from total) > 0
              then round(t.amount / (select s from total) * 100, 1) else 0 end
    from t order by t.amount desc;
$$;

create or replace function public.receivables_aging(p_business_id uuid)
returns table (bucket text, amount numeric, invoice_count bigint)
language sql stable security invoker set search_path = public as $$
  select case
           when due_date is null                       then 'no_due_date'
           when due_date >= current_date               then 'not_due'
           when current_date - due_date <= 30          then '1_30'
           when current_date - due_date <= 60          then '31_60'
           when current_date - due_date <= 90          then '61_90'
           else '90_plus'
         end as bucket,
         sum(total - amount_paid) as amount,
         count(*)                 as invoice_count
    from public.invoices
   where business_id = p_business_id
     and status in ('sent', 'partial', 'overdue')
   group by 1
   order by 1;
$$;

-- ---------------------------------------------------------------------
-- Public invoice view.
--
-- Backs the "share this invoice on WhatsApp" link. SECURITY DEFINER because
-- the recipient is not authenticated, but it is keyed on an unguessable
-- 36-character token and returns only what a customer may see: no bank
-- credentials beyond the payment handles the owner chose to publish, no
-- internal ids, no other invoices.
-- ---------------------------------------------------------------------
create or replace function public.public_invoice(p_token text)
returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'invoice_number', i.invoice_number,
    'status',         i.status,
    'issue_date',     i.issue_date,
    'due_date',       i.due_date,
    'currency',       i.currency,
    'subtotal',       i.subtotal,
    'discount',       i.discount_amount,
    'vat_rate',       i.vat_rate,
    'vat_amount',     i.vat_amount,
    'total',          i.total,
    'amount_paid',    i.amount_paid,
    'notes',          i.notes,
    'business', jsonb_build_object(
      'name',            b.name,
      'name_ar',         b.name_ar,
      'phone',           b.phone,
      'email',           b.email,
      'address',         b.address,
      'logo_url',        b.logo_url,
      'tax_number',      b.tax_number,
      'bank_name',       b.bank_name,
      'bank_iban',       b.bank_iban,
      'instapay_handle', b.instapay_handle,
      'wallet_number',   b.wallet_number
    ),
    'customer', jsonb_build_object(
      'name',    c.name,
      'name_ar', c.name_ar,
      'company', c.company,
      'address', c.address
    ),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'description',    it.description,
               'description_ar', it.description_ar,
               'quantity',       it.quantity,
               'unit_price',     it.unit_price,
               'line_total',     it.line_total
             ) order by it.position)
        from public.invoice_items it where it.invoice_id = i.id), '[]'::jsonb)
  )
  from public.invoices i
  join public.businesses b on b.id = i.business_id
  left join public.customers c on c.id = i.customer_id
  where i.public_share_token = p_token
    and i.status <> 'draft'
    and i.status <> 'void';
$$;

revoke all on function public.public_invoice(text) from public;
grant execute on function public.public_invoice(text) to anon, authenticated;
