-- ═════════════════════════════════════════════════════════════════════
-- Security hardening for Intelligence Engine functions.
--
-- cashflow_forecast takes a business_id and, as SECURITY DEFINER, bypassed RLS
-- — a signed-in user could read another business's forecast. Switch it to
-- SECURITY INVOKER so RLS on invoices/invoice_installments scopes it to the
-- caller's own data (passing someone else's id returns zeros).
--
-- Internal maintenance/trigger functions are revoked from anon/authenticated so
-- they can't be invoked directly over the REST RPC surface. Triggers still run
-- them (triggers execute as the table owner regardless of these grants), and
-- the daily job calls mark_overdue_installments with the service-role key.
-- ═════════════════════════════════════════════════════════════════════

create or replace function public.cashflow_forecast(p_business_id uuid, p_days int default 90)
returns jsonb language sql stable security invoker set search_path = public as $$
  with insts as (
    select ii.due_date, ii.amount from public.invoice_installments ii
    where ii.business_id = p_business_id and ii.status in ('pending','overdue')
      and ii.due_date <= current_date + p_days
  ),
  invs as (
    select i.due_date, (i.total - i.amount_paid) as amount from public.invoices i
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
revoke all on function public.cashflow_forecast(uuid, int) from public, anon;
grant execute on function public.cashflow_forecast(uuid, int) to authenticated;

revoke all on function public.mark_overdue_installments() from public, anon, authenticated;
revoke all on function public.recompute_product_stats(uuid) from public, anon, authenticated;
revoke all on function public.log_invoice_paid_event() from public, anon, authenticated;
revoke all on function public.invoice_items_product_stats() from public, anon, authenticated;
