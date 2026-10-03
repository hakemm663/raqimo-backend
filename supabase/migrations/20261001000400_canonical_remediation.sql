-- ═════════════════════════════════════════════════════════════════════
-- Canonical remediation — advisor fixes + contract alignment.
--
-- A corrective migration layered on top of the released schema (the objects it
-- touches were created by migrations already applied to production, so they are
-- fixed here rather than edited in place). Everything is idempotent and
-- non-destructive.
--
--   1. vat_summary: purge the dead 'cancelled' predicate (contract A) and scope
--      to the business's own currency, like every other report.
--   2. notifications.type CHECK (contract D) — with a guarded, non-destructive
--      remap of any legacy type so the constraint applies cleanly on prod.
--   3. Explicit policies on the 4 RLS-enabled-but-no-policy tables (advisor 0008)
--      so their deny-by-default posture is intentional and documented.
--   4. SET search_path on the 3 mutable-search_path functions (advisor 0011).
--   5. Covering indexes for the remaining unindexed foreign keys (advisor 0001).
--   6. Drop the duplicate invoices unique index (advisor 0009).
--   7. Drop the legacy "owner manages own X" policies that duplicate the Raqimo
--      _read/_write policies (advisor 0006, the clearly-safe subset).
-- ═════════════════════════════════════════════════════════════════════

-- ─────────────────────────────────────────────────────────────────────
-- 1. vat_summary — canonical statuses + business currency only
-- ─────────────────────────────────────────────────────────────────────
create or replace function public.vat_summary(
  p_business_id uuid,
  p_from date default (date_trunc('quarter', public.business_today())::date),
  p_to   date default public.business_today()
)
returns jsonb
language sql stable security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to),
    'output_vat',   coalesce(sum(vat_amount), 0),
    'taxable_base', coalesce(sum(subtotal - discount_amount), 0),
    'invoice_count', count(*),
    'currency', public.business_currency(p_business_id))
  from public.invoices
  where business_id = p_business_id
    and status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
    and currency = public.business_currency(p_business_id)
    and issue_date between p_from and p_to;
$$;
revoke all on function public.vat_summary(uuid, date, date) from public, anon;
grant execute on function public.vat_summary(uuid, date, date) to authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────
-- 2. notifications.type — canonical persisted set (contract D)
--     Eight types are emitted by the app: the six centrally-catalogued ones
--     plus `invoice_created` (invoices.service) and `overdue_digest`
--     (jobs.service, the weekly overdue summary — distinct from the
--     per-invoice `overdue_alert`). The latter two carry bilingual copy built
--     at their call sites rather than in notification-catalog.ts.
--     Grandfather any genuinely-dead legacy type (e.g. `invoice_voided` from a
--     removed feature) by stashing the original in data.legacy_type and mapping
--     it to the neutral 'account_health' bucket, so the strict CHECK applies
--     without dropping a user-visible inbox row.
-- ─────────────────────────────────────────────────────────────────────
do $$
begin
  update public.notifications
     set data = coalesce(data, '{}'::jsonb) || jsonb_build_object('legacy_type', type),
         type = 'account_health'
   where type not in ('invoice_viewed', 'payment_received', 'overdue_alert',
                      'installment_due', 'subscription_activated', 'account_health',
                      'invoice_created', 'overdue_digest');
end $$;

alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('invoice_viewed', 'payment_received', 'overdue_alert',
                  'installment_due', 'subscription_activated', 'account_health',
                  'invoice_created', 'overdue_digest'));

-- ─────────────────────────────────────────────────────────────────────
-- 3. Explicit policies on RLS-enabled, no-policy tables (advisor 0008)
--     All four are written only by SECURITY DEFINER RPCs (service role /
--     definer), never by a user client through PostgREST. Make the deny-all
--     posture for anon/authenticated explicit so a future reader does not
--     "fix" it by adding a permissive policy.
-- ─────────────────────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['contact_messages', 'account_deletion_requests',
                           'account_deletion_audit', 'chat_messages']
  loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists %I on public.%I', t || '_no_direct_access', t);
      execute format(
        'create policy %I on public.%I as restrictive for all to anon, authenticated using (false) with check (false)',
        t || '_no_direct_access', t);
    end if;
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────
-- 4. Pin search_path on the 3 mutable-search_path functions (advisor 0011)
-- ─────────────────────────────────────────────────────────────────────
alter function public.touch_updated_at()  set search_path = public;
alter function public.compute_line_total() set search_path = public;
alter function public.safe_uuid(text)      set search_path = public;

-- ─────────────────────────────────────────────────────────────────────
-- 5. Covering indexes for unindexed foreign keys (advisor 0001)
--     invoice_items.product_id is already covered by invoice_items_product_idx
--     (20261001000100 §11); the remaining eleven are added here.
-- ─────────────────────────────────────────────────────────────────────
create index if not exists ai_conversations_user_idx        on public.ai_conversations (user_id);
create index if not exists ai_messages_business_idx          on public.ai_messages (business_id);
create index if not exists ai_tool_calls_user_idx            on public.ai_tool_calls (user_id);
create index if not exists chat_messages_business_idx        on public.chat_messages (business_id);
create index if not exists contact_messages_handled_by_idx   on public.contact_messages (handled_by);
create index if not exists expenses_created_by_idx           on public.expenses (created_by);
create index if not exists invoice_installments_paid_pay_idx on public.invoice_installments (paid_payment_id);
create index if not exists invoices_created_by_idx           on public.invoices (created_by);
create index if not exists notifications_business_idx        on public.notifications (business_id);
create index if not exists payment_transactions_sub_idx      on public.payment_transactions (subscription_id);
create index if not exists payments_created_by_idx           on public.payments (created_by);

-- ─────────────────────────────────────────────────────────────────────
-- 6. Drop the duplicate invoices unique index (advisor 0009)
--     invoices_business_invoice_number_unique == invoices_business_number_uq.
--     Keep the _uq one.
-- ─────────────────────────────────────────────────────────────────────
drop index if exists public.invoices_business_invoice_number_unique;

-- ─────────────────────────────────────────────────────────────────────
-- 7. Drop legacy "owner manages own X" policies (advisor 0006)
--     Pre-Raqimo leftovers that duplicate the Raqimo _read / _write policies
--     for SELECT/INSERT/UPDATE/DELETE. Dropping them removes the overlap
--     without reducing access (the Raqimo policies grant the same or stricter).
-- ─────────────────────────────────────────────────────────────────────
drop policy if exists "owner manages own business"      on public.businesses;
drop policy if exists "owner reads own business"         on public.businesses;
drop policy if exists "owner manages own customers"      on public.customers;
drop policy if exists "owner manages own expenses"       on public.expenses;
drop policy if exists "owner manages own invoice items"  on public.invoice_items;
drop policy if exists "owner manages own invoices"       on public.invoices;
