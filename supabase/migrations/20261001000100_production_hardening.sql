-- ═════════════════════════════════════════════════════════════════════
-- Production hardening — security, data integrity, and one set of numbers.
--
-- Why this migration exists (all found in the Oct 2026 production audit):
--
--  SECURITY
--   1. The Supabase anon key is public (it ships in the web bundle and the
--      app). Anyone can therefore call PostgREST directly, bypassing the API.
--      Several SECURITY DEFINER helpers were executable by `anon`, so an
--      unauthenticated caller could create products in any business
--      (find_or_create_product), burn another business's invoice numbers
--      (next_invoice_number), enumerate accounts and block deletion requests
--      (create_account_deletion_request / verify_account_deletion_otp).
--      → EXECUTE is revoked from anon/authenticated on every internal helper.
--   2. `subscriptions` was writable by business admins, so an owner could set
--      their own plan to 'business' without paying. → Subscriptions and
--      payment_transactions are now read-only to users; only the service role
--      (Paymob webhook) writes them. Cancelling goes through an RPC.
--   3. Invoice money columns (total, amount_paid, …) and status were writable
--      by any member through PostgREST. → A guard trigger makes them derived
--      only, and enforces the invoice lifecycle in the database so the API,
--      the AI agent and a direct PostgREST call all obey the same rules.
--   4. Foreign keys do not check RLS, so a row could reference another
--      business's customer/product/invoice by UUID. → Same-business triggers.
--   5. The free-plan limit lived only in the API. → Enforced on insert.
--   6. public_invoice() returned business_id to anonymous callers.
--
--  INTEGRITY
--   7. Voiding a paid invoice left its payments counted as income.
--      → Voiding requires no recorded payments; analytics ignore payments on
--        void invoices (historic rows).
--   8. Overpayment / currency mismatch were only checked in the API (racy).
--      → Checked in the database under a row lock.
--   9. Invoices never became 'overdue' unless something else touched them.
--      → mark_overdue_invoices() for the daily job.
--
--  ANALYTICS — one definition everywhere (web, mobile, AI, insights):
--   revenue(P)         = Σ total of invoices ISSUED in P, excluding draft/void
--   collected(P)       = Σ payments RECEIVED in P (Cairo date), excluding
--                        payments on void invoices — real money in
--   expenses(P)        = Σ expenses spent in P
--   net_profit(P)      = collected − expenses (cash basis: money in − money out)
--   collection_rate(P) = Σ amount_paid / Σ total over invoices issued in P,
--                        0–100
--   outstanding        = Σ (total − amount_paid) over sent/partial/overdue now
--   All money figures are in the business's default currency; invoices in
--   other currencies are counted separately (other_currency_invoice_count)
--   instead of being added to EGP as if they were the same money.
--
-- Idempotent and non-destructive: no data is deleted or rewritten.
-- ═════════════════════════════════════════════════════════════════════

-- ─────────────────────────────────────────────────────────────────────
-- 0. Small helpers
-- ─────────────────────────────────────────────────────────────────────

-- True when the current statement comes from a signed-in end user (a JWT with
-- a subject). Service role, the SQL editor, migrations and cron run with no
-- uid and are trusted maintenance paths.
create or replace function public.is_end_user_request()
returns boolean
language sql stable
set search_path = public
as $$ select auth.uid() is not null $$;

-- Internal-write flag: set by the database's own recalculation routines so the
-- guard triggers can tell "the DB is deriving totals" from "a client is
-- writing totals". Transaction-local and always switched back off.
create or replace function public.raqimo_internal()
returns boolean
language sql stable
set search_path = public
as $$ select coalesce(current_setting('raqimo.internal', true), '') = 'on' $$;

-- Business "today" (Africa/Cairo). Invoices, due dates and payment dates are
-- business-calendar dates, not UTC dates.
create or replace function public.business_today()
returns date
language sql stable
set search_path = public
as $$ select (now() at time zone 'Africa/Cairo')::date $$;

-- ─────────────────────────────────────────────────────────────────────
-- 0b. Deleting a business must delete its data
--     The pre-Raqimo tables (customers, invoices, invoice_items, expenses,
--     chat_messages) were created without ON DELETE CASCADE, so deleting a
--     business that had invoices failed — which also broke in-app account
--     deletion (an App Store / Play requirement). Re-point those foreign keys
--     to cascade; constraints that already cascade are left untouched.
-- ─────────────────────────────────────────────────────────────────────
do $$
declare r record;
begin
  for r in
    select c.conname, c.conrelid::regclass as tbl, a.attname as col,
           c.confrelid::regclass as ref_tbl, fa.attname as ref_col
      from pg_constraint c
      join pg_attribute a  on a.attrelid = c.conrelid  and a.attnum = c.conkey[1]
      join pg_attribute fa on fa.attrelid = c.confrelid and fa.attnum = c.confkey[1]
     where c.contype = 'f' and c.confdeltype <> 'c'
       and array_length(c.conkey, 1) = 1
       and (
         (c.confrelid = 'public.businesses'::regclass and c.conrelid in (
            'public.customers'::regclass, 'public.invoices'::regclass,
            'public.expenses'::regclass, 'public.chat_messages'::regclass))
         or (c.confrelid = 'public.invoices'::regclass and c.conrelid = 'public.invoice_items'::regclass)
       )
  loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
    execute format('alter table %s add constraint %I foreign key (%I) references %s(%I) on delete cascade',
                   r.tbl, r.conname, r.col, r.ref_tbl, r.ref_col);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────
-- 1. Recalculation — the only writer of derived invoice columns
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.recalc_invoice(p_invoice_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_subtotal numeric(14,2);
  v_discount numeric(14,2);
  v_rate     numeric(5,2);
  v_vat      numeric(14,2);
  v_total    numeric(14,2);
  v_paid     numeric(14,2);
  v_due      date;
  v_status   public.invoice_status;
  v_business uuid;
begin
  select discount_amount, vat_rate, due_date, status, business_id
    into v_discount, v_rate, v_due, v_status, v_business
    from public.invoices where id = p_invoice_id;
  if not found then return; end if;

  -- A signed-in user calling this directly may only recalculate invoices of a
  -- business they can write to. Calls from triggers (pg_trigger_depth() > 0)
  -- run inside a write that already passed row level security — including
  -- cascading deletes, where the membership rows may already be gone.
  if pg_trigger_depth() = 0 and public.is_end_user_request()
     and not public.is_business_writer(v_business) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select coalesce(sum(line_total), 0) into v_subtotal
    from public.invoice_items where invoice_id = p_invoice_id;
  v_vat   := round(greatest(v_subtotal - v_discount, 0) * v_rate / 100.0, 2);
  v_total := round(greatest(v_subtotal - v_discount, 0) + v_vat, 2);
  select coalesce(sum(amount), 0) into v_paid
    from public.payments where invoice_id = p_invoice_id;

  -- Canonical statuses: draft|sent|partial|paid|overdue|void (no 'cancelled').
  if v_status not in ('void', 'draft') then
    if v_paid >= v_total and v_total > 0 then v_status := 'paid';
    elsif v_paid > 0 and v_due is not null and v_due < public.business_today() then v_status := 'overdue';
    elsif v_paid > 0 then v_status := 'partial';
    elsif v_due is not null and v_due < public.business_today() then v_status := 'overdue';
    else v_status := 'sent';
    end if;
  end if;

  perform set_config('raqimo.internal', 'on', true);
  update public.invoices
     set subtotal = v_subtotal, vat_amount = v_vat, total = v_total,
         -- A void invoice carries no money: it never counts as collected and its
         -- derived balance is always zero, even if historic payment rows remain.
         amount_paid = case when v_status = 'void' then 0 else v_paid end,
         status = v_status, updated_at = now(),
         paid_at = case when v_status = 'paid' then coalesce(paid_at, now()) else null end
   where id = p_invoice_id;
  perform set_config('raqimo.internal', 'off', true);
end $$;

-- Flip open invoices whose due date has passed to 'overdue' (daily job).
-- Returns the rows that changed so the job can notify each owner once.
create or replace function public.mark_overdue_invoices()
returns table (invoice_id uuid, business_id uuid, invoice_number text,
               outstanding numeric, currency public.currency_code, customer_name text)
language plpgsql
security definer
set search_path = public
as $$
begin
  perform set_config('raqimo.internal', 'on', true);
  return query
  with flipped as (
    update public.invoices i
       set status = 'overdue', updated_at = now()
     where i.status in ('sent', 'partial')
       and i.due_date is not null
       and i.due_date < public.business_today()
       and i.total > i.amount_paid
    returning i.id, i.business_id, i.invoice_number, (i.total - i.amount_paid) as outstanding,
              i.currency, i.customer_id
  )
  select f.id, f.business_id, f.invoice_number, f.outstanding, f.currency, c.name
    from flipped f left join public.customers c on c.id = f.customer_id;
  perform set_config('raqimo.internal', 'off', true);
end $$;

-- ─────────────────────────────────────────────────────────────────────
-- 2. Free-plan quota — one implementation, used by the API and the DB guard
-- ─────────────────────────────────────────────────────────────────────

-- Effective plan: a paid plan only counts while its period is current.
create or replace function public.effective_plan(p_business_id uuid)
returns text
language sql stable
security definer
set search_path = public
as $$
  select coalesce((
    select s.plan from public.subscriptions s
     where s.business_id = p_business_id
       and s.status in ('active', 'trialing')
       and (s.plan = 'free' or s.current_period_end is null or s.current_period_end > now())
     limit 1), 'free');
$$;

-- Quota for the current monthly window (join-date anniversary, day clamped:
-- joined on the 31st → resets on the 28th/29th/30th in short months).
create or replace function public.invoice_quota(p_business_id uuid)
returns jsonb
language plpgsql stable
security definer
set search_path = public
as $$
declare
  v_joined timestamptz;
  v_months int;
  v_start  timestamptz;
  v_plan   text;
  v_limit  int;
  v_used   int;
begin
  if public.is_end_user_request() and not public.is_business_member(p_business_id) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select created_at into v_joined from public.businesses where id = p_business_id;
  if v_joined is null then v_joined := now(); end if;

  v_months := (extract(year from now() at time zone 'UTC')::int - extract(year from v_joined at time zone 'UTC')::int) * 12
            + (extract(month from now() at time zone 'UTC')::int - extract(month from v_joined at time zone 'UTC')::int);
  v_start := v_joined + make_interval(months => v_months);
  if v_start > now() then
    v_months := v_months - 1;
    v_start := v_joined + make_interval(months => v_months);
  end if;

  v_plan  := public.effective_plan(p_business_id);
  v_limit := case when v_plan = 'free' then 10 else null end;

  select count(*) into v_used
    from public.invoices
   where business_id = p_business_id and status <> 'void' and created_at >= v_start;

  return jsonb_build_object(
    'plan', v_plan,
    'limit', v_limit,
    'used', v_used,
    'remaining', case when v_limit is null then null else greatest(v_limit - v_used, 0) end,
    'window_start', v_start,
    'resets_at', v_joined + make_interval(months => v_months + 1)
  );
end $$;

-- ─────────────────────────────────────────────────────────────────────
-- 3. Invoice guard — lifecycle rules enforced in the database
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.invoices_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quota jsonb;
begin
  -- Trusted maintenance paths and the DB's own recalculation skip the guard.
  if not public.is_end_user_request() or public.raqimo_internal() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- Derived columns always start empty; the item triggers fill them.
    new.subtotal        := 0;
    new.vat_amount      := 0;
    new.total           := 0;
    new.amount_paid     := 0;
    new.paid_at         := null;
    new.invoice_number  := null;                        -- numbering trigger assigns
    new.public_share_token := encode(gen_random_bytes(18), 'hex'); -- never client-chosen
    if new.status not in ('draft', 'sent') then
      raise exception 'A new invoice can only be saved as a draft or sent.'
        using errcode = 'P0001', hint = 'invoice_status_not_allowed';
    end if;
    if new.customer_id is not null and not exists (
      select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
    ) then
      raise exception 'That customer does not belong to this business.'
        using errcode = 'P0001', hint = 'customer_not_in_business';
    end if;

    -- Free-plan limit (the API checks first for a friendly message; this is
    -- the backstop for every other path).
    v_quota := public.invoice_quota(new.business_id);
    if (v_quota->>'limit') is not null and (v_quota->>'remaining')::int <= 0 then
      raise exception 'Free plan limit reached for this month.'
        using errcode = 'P0001', hint = 'free_plan_limit';
    end if;
    return new;
  end if;

  -- UPDATE ---------------------------------------------------------------
  -- Identity and derived columns are never client-writable.
  new.id                 := old.id;
  new.business_id        := old.business_id;
  new.invoice_number     := old.invoice_number;
  new.public_share_token := old.public_share_token;
  new.created_by         := old.created_by;
  new.created_at         := old.created_at;
  new.subtotal           := old.subtotal;
  new.vat_amount         := old.vat_amount;
  new.total              := old.total;
  new.amount_paid        := old.amount_paid;
  new.paid_at            := old.paid_at;

  if old.status = 'void' then
    raise exception 'This invoice is void and can no longer be changed.'
      using errcode = 'P0001', hint = 'invoice_void';
  end if;

  if new.status is distinct from old.status then
    if new.status = 'void' then
      if old.amount_paid > 0 then
        raise exception 'This invoice has recorded payments. Remove the payments before voiding it.'
          using errcode = 'P0001', hint = 'invoice_has_payments';
      end if;
    elsif old.status = 'draft' and new.status = 'sent' then
      null; -- sending a draft is the one manual transition
    else
      raise exception 'Invoice status is updated automatically from payments and due dates.'
        using errcode = 'P0001', hint = 'invoice_status_managed';
    end if;
  end if;

  -- Once money has been received, the commercial terms are locked.
  if old.amount_paid > 0 and (
       new.currency        is distinct from old.currency
    or new.discount_amount is distinct from old.discount_amount
    or new.vat_rate        is distinct from old.vat_rate
    or new.customer_id     is distinct from old.customer_id
    or new.issue_date      is distinct from old.issue_date) then
    raise exception 'This invoice already has payments, so its amounts, customer and currency are locked.'
      using errcode = 'P0001', hint = 'invoice_locked_paid';
  end if;

  if new.customer_id is distinct from old.customer_id and new.customer_id is not null and not exists (
    select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
  ) then
    raise exception 'That customer does not belong to this business.'
      using errcode = 'P0001', hint = 'customer_not_in_business';
  end if;

  return new;
end $$;

-- "a_" prefix: BEFORE triggers fire in name order, and the guard must run
-- before invoices_assign_number so the number it assigns is kept.
drop trigger if exists invoices_guard_trg on public.invoices;
drop trigger if exists a_invoices_guard_trg on public.invoices;
create trigger a_invoices_guard_trg
  before insert or update on public.invoices
  for each row execute function public.invoices_guard();

-- After a user changes something that affects totals or status, re-derive.
create or replace function public.invoices_after_update_recalc()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.raqimo_internal() then return new; end if;
  if new.discount_amount is distinct from old.discount_amount
     or new.vat_rate     is distinct from old.vat_rate
     or new.due_date     is distinct from old.due_date
     or (old.status = 'draft' and new.status = 'sent') then
    perform public.recalc_invoice(new.id);
  end if;
  -- Voiding an invoice must take its lines out of product sales stats.
  if new.status = 'void' and old.status <> 'void' then
    perform public.recompute_product_stats(ii.product_id)
       from (select distinct product_id from public.invoice_items
              where invoice_id = new.id and product_id is not null) ii;
  end if;
  return new;
end $$;

drop trigger if exists invoices_after_update_recalc_trg on public.invoices;
create trigger invoices_after_update_recalc_trg
  after update on public.invoices
  for each row execute function public.invoices_after_update_recalc();

-- ─────────────────────────────────────────────────────────────────────
-- 4. Line items — locked once paid or void, products must be same-business
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.invoice_items_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv record;
  v_row public.invoice_items;
begin
  if not public.is_end_user_request() then
    return coalesce(new, old);
  end if;
  v_row := coalesce(new, old);
  select id, business_id, status, amount_paid into v_inv
    from public.invoices where id = v_row.invoice_id;
  if not found then
    return coalesce(new, old); -- parent being deleted in the same statement
  end if;
  if v_inv.status = 'void' then
    raise exception 'This invoice is void and can no longer be changed.'
      using errcode = 'P0001', hint = 'invoice_void';
  end if;
  if v_inv.amount_paid > 0 then
    raise exception 'This invoice already has payments, so its items are locked.'
      using errcode = 'P0001', hint = 'invoice_locked_paid';
  end if;
  if tg_op <> 'DELETE' and new.product_id is not null and not exists (
    select 1 from public.products p where p.id = new.product_id and p.business_id = v_inv.business_id
  ) then
    raise exception 'That product does not belong to this business.'
      using errcode = 'P0001', hint = 'product_not_in_business';
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists invoice_items_guard_trg on public.invoice_items;
-- Named with a leading "a_" so it fires before the compute/autocatalog
-- triggers (BEFORE triggers fire in name order).
drop trigger if exists a_invoice_items_guard_trg on public.invoice_items;
create trigger a_invoice_items_guard_trg
  before insert or update or delete on public.invoice_items
  for each row execute function public.invoice_items_guard();

-- ─────────────────────────────────────────────────────────────────────
-- 5. Payments — same business, invoice currency, no overpayment, no void
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.payments_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inv record;
  v_other numeric(14,2);
begin
  if new.invoice_id is null then
    return new; -- an unlinked receipt (e.g. a deposit) is allowed
  end if;

  -- Lock the invoice row so two concurrent payments cannot both pass the
  -- overpayment check.
  select id, business_id, status, total, currency into v_inv
    from public.invoices where id = new.invoice_id for update;
  if not found or v_inv.business_id <> new.business_id then
    raise exception 'That invoice does not belong to this business.'
      using errcode = 'P0001', hint = 'invoice_not_in_business';
  end if;

  if tg_op = 'INSERT' or new.invoice_id is distinct from old.invoice_id or new.amount is distinct from old.amount then
    if v_inv.status = 'void' then
      raise exception 'You cannot record a payment on a void invoice.'
        using errcode = 'P0001', hint = 'invoice_void';
    end if;
    if v_inv.status = 'draft' then
      raise exception 'Send the invoice before recording a payment.'
        using errcode = 'P0001', hint = 'invoice_draft';
    end if;
    select coalesce(sum(amount), 0) into v_other
      from public.payments
     where invoice_id = new.invoice_id
       and (tg_op = 'INSERT' or id <> new.id);
    if v_other + new.amount > v_inv.total + 0.005 then
      raise exception 'That is more than the invoice still owes (% remaining).',
        to_char(greatest(v_inv.total - v_other, 0), 'FM999999999990.00')
        using errcode = 'P0001', hint = 'overpayment';
    end if;
  end if;

  -- A payment on an invoice is always in the invoice's currency.
  new.currency := v_inv.currency;
  return new;
end $$;

drop trigger if exists payments_guard_trg on public.payments;
create trigger payments_guard_trg
  before insert or update on public.payments
  for each row execute function public.payments_guard();

-- ─────────────────────────────────────────────────────────────────────
-- 6. Installments & events — same-business references
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.same_business_invoice_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.invoices i
                  where i.id = new.invoice_id and i.business_id = new.business_id) then
    raise exception 'That invoice does not belong to this business.'
      using errcode = 'P0001', hint = 'invoice_not_in_business';
  end if;
  return new;
end $$;

drop trigger if exists invoice_installments_biz_guard on public.invoice_installments;
create trigger invoice_installments_biz_guard
  before insert or update of invoice_id, business_id on public.invoice_installments
  for each row execute function public.same_business_invoice_guard();

drop trigger if exists invoice_events_biz_guard on public.invoice_events;
create trigger invoice_events_biz_guard
  before insert on public.invoice_events
  for each row execute function public.same_business_invoice_guard();

-- ─────────────────────────────────────────────────────────────────────
-- 7. RLS tightening
-- ─────────────────────────────────────────────────────────────────────

-- Billing state is written only by the verified payment webhook.
drop policy if exists subscriptions_write on public.subscriptions;
drop policy if exists payment_transactions_write on public.payment_transactions;

-- Viewers can read installments/fiscal settings; only writers change them.
drop policy if exists invoice_installments_all on public.invoice_installments;
drop policy if exists invoice_installments_read on public.invoice_installments;
drop policy if exists invoice_installments_write on public.invoice_installments;
create policy invoice_installments_read on public.invoice_installments
  for select using (public.is_business_member(business_id));
create policy invoice_installments_write on public.invoice_installments
  for all using (public.is_business_writer(business_id)) with check (public.is_business_writer(business_id));

drop policy if exists fiscal_settings_all on public.fiscal_settings;
drop policy if exists fiscal_settings_read on public.fiscal_settings;
drop policy if exists fiscal_settings_write on public.fiscal_settings;
create policy fiscal_settings_read on public.fiscal_settings
  for select using (public.is_business_member(business_id));
create policy fiscal_settings_write on public.fiscal_settings
  for all using (public.is_business_writer(business_id)) with check (public.is_business_writer(business_id));

-- Members may only log owner-side events (sent/delivered); customer-side
-- events (opened/viewed/downloaded) come from the public link function and
-- 'paid' comes from the payment trigger.
drop policy if exists invoice_events_insert on public.invoice_events;
create policy invoice_events_insert on public.invoice_events
  for insert with check (public.is_business_writer(business_id) and type in ('sent', 'delivered'));

-- Cancelling a subscription (at period end) — the one user-initiated billing
-- write, behind an admin check.
create or replace function public.request_subscription_cancel(p_business_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_row public.subscriptions;
begin
  if not public.is_business_admin(p_business_id) then
    raise exception 'Only the owner or an admin can manage the subscription.' using errcode = '42501';
  end if;
  update public.subscriptions set cancel_at_period_end = true, updated_at = now()
   where business_id = p_business_id and plan <> 'free'
  returning * into v_row;
  if not found then
    raise exception 'There is no paid subscription to cancel.' using errcode = 'P0002';
  end if;
  return jsonb_build_object('plan', v_row.plan, 'status', v_row.status,
    'current_period_end', v_row.current_period_end, 'cancel_at_period_end', v_row.cancel_at_period_end);
end $$;

-- ─────────────────────────────────────────────────────────────────────
-- 8. Public invoice link — no internal ids, de-duplicated tracking
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.public_invoice(p_token text)
returns jsonb
language sql
stable security definer
set search_path = public
as $$
  select jsonb_build_object(
    'invoice_number', i.invoice_number, 'status', i.status, 'issue_date', i.issue_date, 'due_date', i.due_date,
    'currency', i.currency, 'subtotal', i.subtotal, 'discount', i.discount_amount, 'discount_amount', i.discount_amount,
    'vat_rate', i.vat_rate, 'vat_amount', i.vat_amount, 'total', i.total, 'amount_paid', i.amount_paid,
    'balance_due', greatest(i.total - i.amount_paid, 0), 'notes', i.notes,
    'business', jsonb_build_object('name', b.name, 'name_ar', b.name_ar, 'phone', b.phone, 'email', b.email,
                                   'address', b.address, 'logo_url', b.logo_url, 'tax_number', b.tax_number,
                                   'commercial_register', b.commercial_register,
                                   'bank_name', b.bank_name, 'bank_iban', b.bank_iban,
                                   'instapay_handle', b.instapay_handle, 'wallet_number', b.wallet_number),
    'customer', jsonb_build_object('name', c.name, 'name_ar', c.name_ar, 'company', c.company, 'address', c.address),
    'items', coalesce((select jsonb_agg(jsonb_build_object('description', it.description, 'description_ar', it.description_ar,
                                                           'quantity', it.quantity, 'unit_price', it.unit_price,
                                                           'line_total', it.line_total) order by it.position)
                         from public.invoice_items it where it.invoice_id = i.id), '[]'::jsonb))
  from public.invoices i
  join public.businesses b on b.id = i.business_id
  left join public.customers c on c.id = i.customer_id
  where i.public_share_token = p_token and i.status not in ('draft', 'void');
$$;

-- Records a customer-side event from the public link (contract C). This is the
-- single SECURITY DEFINER entry point the UNAUTHENTICATED public controller
-- calls, so it never needs the service-role key (fixes S3): pass the verified
-- caller id as p_viewer_id and the function refuses to log the owner/any member
-- previewing their own link.
--
-- De-duplication: the same viewer (same IP) repeating an event within a 30-minute
-- window does NOT create a new row — instead meta.view_count is incremented on the
-- existing row (and meta.last_view_at bumped), so the timeline and the owner's
-- phone stay calm. The owner is notified at most once per 'viewed' per 6 hours.
--
-- Returns { logged, notify, invoice_id, view_count, deduped?, owner_preview? }.
-- Both the 6-arg (public link) and 7-arg forms must be dropped before the create
-- so there is no ambiguous overload when called with 6 positional args.
drop function if exists public.log_invoice_event(text, public.invoice_event_type, public.invoice_event_channel, jsonb, inet, text);
drop function if exists public.log_invoice_event(text, public.invoice_event_type, public.invoice_event_channel, jsonb, inet, text, uuid);
create or replace function public.log_invoice_event(
  p_token text,
  p_type public.invoice_event_type,
  p_channel public.invoice_event_channel default 'web',
  p_meta jsonb default null,
  p_ip inet default null,
  p_ua text default null,
  p_viewer_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice_id  uuid;
  v_business_id uuid;
  v_notify      boolean := false;
  v_existing    public.invoice_events;
  v_count       int;
begin
  if p_type not in ('link_opened', 'viewed', 'pdf_downloaded') then
    raise exception 'event type not allowed from the public link';
  end if;

  select id, business_id into v_invoice_id, v_business_id
    from public.invoices
   where public_share_token = p_token and status not in ('draft', 'void');
  if v_invoice_id is null then
    return jsonb_build_object('logged', false);
  end if;

  -- Never log the owner (or any member) previewing their own invoice link.
  if p_viewer_id is not null and exists (
       select 1 from public.business_members m
        where m.business_id = v_business_id and m.user_id = p_viewer_id) then
    return jsonb_build_object('logged', false, 'owner_preview', true, 'invoice_id', v_invoice_id);
  end if;

  -- Same viewer (IP) within 30 minutes → bump view_count instead of a new row.
  select * into v_existing
    from public.invoice_events e
   where e.invoice_id = v_invoice_id and e.type = p_type
     and e.created_at > now() - interval '30 minutes'
     and e.ip is not distinct from p_ip
   order by e.created_at desc
   limit 1;

  if found then
    v_count := coalesce((v_existing.meta->>'view_count')::int, 1) + 1;
    update public.invoice_events
       set meta = coalesce(v_existing.meta, '{}'::jsonb)
                  || jsonb_build_object('view_count', v_count, 'last_view_at', now())
     where id = v_existing.id;
    return jsonb_build_object('logged', false, 'deduped', true,
                             'view_count', v_count, 'invoice_id', v_invoice_id);
  end if;

  if p_type = 'viewed' then
    v_notify := not exists (select 1 from public.invoice_events e
                             where e.invoice_id = v_invoice_id and e.type = 'viewed'
                               and e.created_at > now() - interval '6 hours');
  end if;

  insert into public.invoice_events (business_id, invoice_id, type, channel, meta, ip, user_agent)
  values (v_business_id, v_invoice_id, p_type, coalesce(p_channel, 'web'),
          coalesce(p_meta, '{}'::jsonb) || jsonb_build_object('view_count', 1),
          p_ip, left(p_ua, 300));

  return jsonb_build_object('logged', true, 'notify', v_notify, 'invoice_id', v_invoice_id, 'view_count', 1);
end $$;

-- ─────────────────────────────────────────────────────────────────────
-- 9. Team lookup (service role only)
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.find_user_id_by_email(p_email text)
returns uuid
language sql stable
security definer
set search_path = public, auth
as $$ select id from auth.users where lower(email) = lower(btrim(p_email)) limit 1 $$;

-- ─────────────────────────────────────────────────────────────────────
-- 10. Analytics — the canonical definitions (see header)
-- ─────────────────────────────────────────────────────────────────────

create or replace function public.business_currency(p_business_id uuid)
returns public.currency_code
language sql stable
set search_path = public
as $$ select coalesce((select default_currency from public.businesses where id = p_business_id), 'EGP'::public.currency_code) $$;

-- Payments that represent real money in: not attached to a void invoice.
create or replace function public.income_payments(p_business_id uuid, p_from date, p_to date)
returns table (paid_on date, amount numeric)
language sql stable
set search_path = public
as $$
  select (p.paid_at at time zone 'Africa/Cairo')::date, p.amount
    from public.payments p
    left join public.invoices i on i.id = p.invoice_id
   where p.business_id = p_business_id
     and p.currency = public.business_currency(p_business_id)
     and (p.invoice_id is null or i.status <> 'void')
     and (p.paid_at at time zone 'Africa/Cairo')::date between p_from and p_to
$$;

-- Canonical period KPIs (contract E). Exposed identically by /reports/home,
-- /reports/summary, the AI layer and insights.
--   invoiced        = Σ total of invoices ISSUED in the period with status in
--                     (sent,partial,paid,overdue) — excludes draft & void.
--   collected       = Σ payments received in the period (Cairo date), EXCLUDING
--                     payments on void invoices (cash basis — via income_payments).
--   expenses        = Σ expense.amount dated in the period.
--   net_cash        = collected − expenses.
--   collection_rate = Σ min(amount_paid,total) over the invoiced set ÷ Σ total of
--                     that set, clamped [0,100]; NULL when the denominator is 0.
-- All money figures are in the business's default currency; other-currency
-- invoices are counted separately, never summed as if they were the same money.
-- `revenue`/`net_profit` are kept as transitional aliases for clients that have
-- not yet migrated to the canonical names; remove once they have.
create or replace function public.home_kpis(p_business_id uuid, p_from date, p_to date)
returns jsonb
language sql stable security invoker
set search_path = public
as $$
  with cur as (select public.business_currency(p_business_id) as c),
  inv as (
    select i.total, i.amount_paid
      from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
       and i.currency = cur.c
       and i.issue_date between p_from and p_to
  ),
  agg as (
    select coalesce(sum(total), 0) as invoiced,
           coalesce(sum(least(amount_paid, total)), 0) as collectible_paid,
           count(*) as invoice_count
      from inv
  ),
  col as (select coalesce(sum(amount), 0) as collected from public.income_payments(p_business_id, p_from, p_to)),
  e as (
    select coalesce(sum(x.amount), 0) as expenses
      from public.expenses x, cur
     where x.business_id = p_business_id and x.currency = cur.c
       and x.spent_at between p_from and p_to
  ),
  other as (
    select count(*) as n from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'paid', 'overdue')
       and i.currency <> cur.c and i.issue_date between p_from and p_to
  )
  select jsonb_build_object(
    'invoiced',        agg.invoiced,
    'collected',       col.collected,
    'expenses',        e.expenses,
    'net_cash',        col.collected - e.expenses,
    'invoice_count',   agg.invoice_count,
    'collection_rate', case when agg.invoiced > 0
                            then least(100, greatest(0, round(agg.collectible_paid / agg.invoiced * 100)))
                            else null end,
    'other_currency_invoice_count', other.n,
    -- transitional aliases (deprecated — read invoiced / net_cash instead)
    'revenue',         agg.invoiced,
    'net_profit',      col.collected - e.expenses
  )
  from agg, col, e, other;
$$;

-- Everything the Home screen needs in one round trip: current + previous KPIs,
-- point-in-time outstanding as of period end, and the income-vs-expense trend.
-- The API layer derives *_change from current/previous with one shared formula.
create or replace function public.home_analytics(
  p_business_id uuid, p_from date, p_to date, p_prev_from date, p_prev_to date,
  p_granularity text default 'day'
)
returns jsonb
language sql stable security invoker
set search_path = public
as $$
  with cur as (select public.business_currency(p_business_id) as c),
  outstanding as (
    -- Unpaid balance of non-void invoices issued on or before period end that
    -- are still open — contract E "outstanding ... as of period end".
    select coalesce(sum(i.total - i.amount_paid), 0) as amt, count(*) as cnt
      from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'overdue')
       and i.currency = cur.c
       and i.issue_date <= p_to
  ),
  buckets as (
    select d::date as bucket_start,
           (case when p_granularity = 'month' then (d + interval '1 month')::date
                 else (d + interval '1 day')::date end) as bucket_end
      from generate_series(
             case when p_granularity = 'month' then date_trunc('month', p_from)::date else p_from end,
             p_to,
             case when p_granularity = 'month' then interval '1 month' else interval '1 day' end) d
  ),
  pays as (select * from public.income_payments(p_business_id, p_from, p_to)),
  trend_rows as (
    select case when p_granularity = 'month' then to_char(b.bucket_start, 'YYYY-MM-01')
                else to_char(b.bucket_start, 'YYYY-MM-DD') end as bucket,
           coalesce((select sum(p.amount) from pays p
                      where p.paid_on >= b.bucket_start and p.paid_on < b.bucket_end), 0) as income,
           coalesce((select sum(e.amount) from public.expenses e, cur
                      where e.business_id = p_business_id
                        and e.currency = cur.c
                        and e.spent_at >= b.bucket_start and e.spent_at < b.bucket_end), 0) as expense
      from buckets b
     order by b.bucket_start
  )
  select jsonb_build_object(
    'currency',                  (select c from cur),
    'current',                   public.home_kpis(p_business_id, p_from, p_to),
    'previous',                  public.home_kpis(p_business_id, p_prev_from, p_prev_to),
    'outstanding',               (select amt from outstanding),
    'outstanding_invoice_count', (select cnt from outstanding),
    'trend', coalesce((select jsonb_agg(jsonb_build_object('date', bucket, 'income', income, 'expense', expense))
                         from trend_rows), '[]'::jsonb)
  );
$$;

-- Summary (v1 /reports/summary + the AI financial context) built on the exact
-- same canonical KPIs, so no screen can disagree. Canonical keys plus the
-- deprecated revenue/net_profit aliases for not-yet-migrated clients.
create or replace function public.business_summary(
  p_business_id uuid,
  p_from date default (public.business_today() - 30),
  p_to date default public.business_today()
)
returns jsonb
language sql stable security invoker
set search_path = public
as $$
  with k as (select public.home_kpis(p_business_id, p_from, p_to) as j),
  out as (
    select coalesce(sum(total - amount_paid), 0) as amt
      from public.invoices
     where business_id = p_business_id and status in ('sent', 'partial', 'overdue')
       and currency = public.business_currency(p_business_id)
       and issue_date <= p_to
  ),
  spd as (
    select avg((i.paid_at at time zone 'Africa/Cairo')::date - i.issue_date)::numeric as days
      from public.invoices i
     where i.business_id = p_business_id and i.status = 'paid' and i.paid_at is not null
       and i.currency = public.business_currency(p_business_id)
       and i.issue_date between p_from and p_to
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to),
    'currency', public.business_currency(p_business_id),
    'invoiced', (k.j->>'invoiced')::numeric,
    'collected', (k.j->>'collected')::numeric,
    'expenses', (k.j->>'expenses')::numeric,
    'net_cash', (k.j->>'net_cash')::numeric,
    'outstanding', (select amt from out),
    'invoice_count', (k.j->>'invoice_count')::int,
    'collection_rate', (k.j->>'collection_rate')::numeric,
    'avg_days_to_paid', round(coalesce((select days from spd), 0), 1),
    -- transitional aliases (deprecated — read invoiced / net_cash instead)
    'revenue', (k.j->>'invoiced')::numeric,
    'net_profit', (k.j->>'net_cash')::numeric
  ) from k;
$$;

create or replace function public.revenue_series(
  p_business_id uuid,
  p_from date default (current_date - interval '30 days')::date,
  p_to date default current_date
)
returns table (day date, income numeric, expense numeric)
language sql stable
set search_path = public
as $$
  select d::date,
         coalesce((select sum(p.amount) from public.income_payments(p_business_id, p_from, p_to) p
                    where p.paid_on = d::date), 0),
         coalesce((select sum(e.amount) from public.expenses e
                    where e.business_id = p_business_id and e.spent_at = d::date
                      and e.currency = public.business_currency(p_business_id)), 0)
    from generate_series(p_from, p_to, interval '1 day') d
   order by d;
$$;

create or replace function public.cash_flow(
  p_business_id uuid,
  p_from date default (date_trunc('year', current_date))::date,
  p_to date default current_date
)
returns table (month date, money_in numeric, money_out numeric, running_balance numeric)
language sql stable
set search_path = public
as $$
  with mo as (select generate_series(date_trunc('month', p_from), date_trunc('month', p_to), interval '1 month')::date as m),
       in_ as (select date_trunc('month', paid_on)::date as m, sum(amount) as amt
                 from public.income_payments(p_business_id, p_from, p_to) group by 1),
       out as (select date_trunc('month', spent_at)::date as m, sum(amount) as amt
                 from public.expenses
                where business_id = p_business_id and spent_at between p_from and p_to
                  and currency = public.business_currency(p_business_id)
                group by 1)
  select mo.m, coalesce(in_.amt, 0), coalesce(out.amt, 0),
         sum(coalesce(in_.amt, 0) - coalesce(out.amt, 0)) over (order by mo.m)
    from mo left join in_ on in_.m = mo.m left join out on out.m = mo.m
   order by mo.m;
$$;

-- Product revenue for the AI and the products screen (non-void sales only).
create or replace function public.top_products(
  p_business_id uuid,
  p_from date default (current_date - interval '90 days')::date,
  p_to date default current_date,
  p_limit int default 5
)
returns table (product_id uuid, name text, quantity numeric, revenue numeric, invoice_count bigint)
language sql stable security invoker
set search_path = public
as $$
  select coalesce(ii.product_id, null) as product_id,
         coalesce(p.name, ii.description) as name,
         sum(ii.quantity) as quantity,
         sum(ii.line_total) as revenue,
         count(distinct i.id) as invoice_count
    from public.invoice_items ii
    join public.invoices i on i.id = ii.invoice_id
    left join public.products p on p.id = ii.product_id
   where i.business_id = p_business_id
     and i.status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
     and i.currency = public.business_currency(p_business_id)
     and i.issue_date between p_from and p_to
   group by coalesce(ii.product_id, null), coalesce(p.name, ii.description)
   order by revenue desc
   limit p_limit;
$$;

-- ─────────────────────────────────────────────────────────────────────
-- 10b. Atomic invoice writes for the API
--      The API used to insert the header, then the items, and delete the
--      header by hand if the items failed. These run in ONE transaction (a
--      PostgREST RPC call is a transaction) as the calling user (SECURITY
--      INVOKER → row level security and every guard trigger above apply).
-- ─────────────────────────────────────────────────────────────────────
create or replace function public.api_create_invoice(p_business_id uuid, p_invoice jsonb, p_items jsonb)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id uuid;
  v_item jsonb;
  v_pos int := 0;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'An invoice needs at least one item.' using errcode = 'P0001', hint = 'invoice_status_not_allowed';
  end if;

  insert into public.invoices (business_id, customer_id, status, currency, issue_date, due_date,
                               discount_amount, vat_rate, notes, created_by, subtotal, total)
  values (p_business_id,
          nullif(p_invoice->>'customer_id', '')::uuid,
          coalesce(nullif(p_invoice->>'status', ''), 'sent')::public.invoice_status,
          coalesce(nullif(p_invoice->>'currency', '')::public.currency_code, public.business_currency(p_business_id)),
          coalesce(nullif(p_invoice->>'issue_date', '')::date, public.business_today()),
          nullif(p_invoice->>'due_date', '')::date,
          coalesce((p_invoice->>'discount_amount')::numeric, 0),
          coalesce((p_invoice->>'vat_rate')::numeric,
                   (select default_vat_rate from public.businesses where id = p_business_id), 14),
          nullif(p_invoice->>'notes', ''),
          auth.uid(), 0, 0)
  returning id into v_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into public.invoice_items (invoice_id, product_id, description, description_ar,
                                      quantity, unit_price, cost_price, position)
    values (v_id,
            nullif(v_item->>'product_id', '')::uuid,
            v_item->>'description',
            nullif(v_item->>'description_ar', ''),
            (v_item->>'quantity')::numeric,
            (v_item->>'unit_price')::numeric,
            nullif(v_item->>'cost_price', '')::numeric,
            v_pos);
    v_pos := v_pos + 1;
  end loop;

  return v_id;
end $$;

create or replace function public.api_replace_invoice_items(p_invoice_id uuid, p_items jsonb)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_item jsonb;
  v_pos int := 0;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'An invoice needs at least one item.' using errcode = 'P0001', hint = 'invoice_status_not_allowed';
  end if;
  delete from public.invoice_items where invoice_id = p_invoice_id;
  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into public.invoice_items (invoice_id, product_id, description, description_ar,
                                      quantity, unit_price, cost_price, position)
    values (p_invoice_id,
            nullif(v_item->>'product_id', '')::uuid,
            v_item->>'description',
            nullif(v_item->>'description_ar', ''),
            (v_item->>'quantity')::numeric,
            (v_item->>'unit_price')::numeric,
            nullif(v_item->>'cost_price', '')::numeric,
            v_pos);
    v_pos := v_pos + 1;
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────
-- 10c. AI proposals: an explicit "executing" state so a double-tap on
--      Confirm cannot execute the same proposal twice, and "failed" so a
--      proposal that could not be applied is visible as such.
-- ─────────────────────────────────────────────────────────────────────
alter table public.ai_tool_calls drop constraint if exists ai_tool_calls_status_check;
alter table public.ai_tool_calls add constraint ai_tool_calls_status_check
  check (status in ('pending', 'executing', 'executed', 'failed', 'expired', 'rejected'));

-- Per-customer money picture for the customers list (one query, RLS applies).
create or replace function public.customer_balances(p_business_id uuid)
returns table (customer_id uuid, invoiced numeric, paid numeric, outstanding numeric,
               open_invoices int, overdue_invoices int, last_invoice_date date)
language sql stable security invoker
set search_path = public
as $$
  select i.customer_id,
         coalesce(sum(i.total), 0),
         coalesce(sum(i.amount_paid), 0),
         coalesce(sum(i.total - i.amount_paid) filter (where i.status in ('sent', 'partial', 'overdue')), 0),
         (count(*) filter (where i.status in ('sent', 'partial', 'overdue')))::int,
         (count(*) filter (where i.status = 'overdue'))::int,
         max(i.issue_date)
    from public.invoices i
   where i.business_id = p_business_id
     and i.customer_id is not null
     and i.status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
   group by i.customer_id;
$$;

-- ─────────────────────────────────────────────────────────────────────
-- 11. Indexes for the hot paths above
-- ─────────────────────────────────────────────────────────────────────
create index if not exists invoices_business_due_idx    on public.invoices (business_id, status, due_date);
create index if not exists invoices_business_created_idx on public.invoices (business_id, created_at);
create index if not exists expenses_business_cat_idx     on public.expenses (business_id, category, spent_at);
create index if not exists invoice_items_product_idx     on public.invoice_items (product_id);
create index if not exists notifications_biz_type_idx    on public.notifications (business_id, type, created_at desc);

-- ─────────────────────────────────────────────────────────────────────
-- 12. Function privileges — least privilege for everything above and the
--     helpers that were open to anon. Revoking from PUBLIC matters because
--     Postgres grants EXECUTE to PUBLIC by default.
-- ─────────────────────────────────────────────────────────────────────
do $$
declare
  r record;
  -- Callable by nobody but the service role / owner (backend admin(), cron,
  -- triggers running as the function owner).
  internal_only text[] := array[
    'next_invoice_number', 'find_or_create_product', 'create_account_deletion_request',
    'verify_account_deletion_otp', 'perform_account_deletion', 'submit_contact_message',
    'purge_contact_messages', 'expire_ai_tool_calls', 'mark_overdue_installments',
    'mark_overdue_invoices', 'recompute_product_stats', 'find_user_id_by_email',
    -- legacy pre-Raqimo functions that exist only on the live database
    'create_invoice', 'get_public_invoice', 'ensure_business', 'dashboard_summary', 'rls_auto_enable'
  ];
  -- Signed-in users only (each checks membership itself or runs as invoker).
  user_only text[] := array[
    'recalc_invoice', 'invoice_quota', 'effective_plan', 'request_subscription_cancel',
    'home_kpis', 'home_analytics', 'business_summary', 'revenue_series', 'cash_flow',
    'top_products', 'top_customers', 'top_debtors', 'receivables_aging', 'expenses_by_category',
    'vat_summary', 'cashflow_forecast', 'customer_balances', 'income_payments', 'business_currency', 'business_today',
    'is_end_user_request', 'raqimo_internal', 'api_create_invoice', 'api_replace_invoice_items'
  ];
  -- Public-link functions: the backend calls these with the anon key.
  public_link text[] := array['public_invoice', 'log_invoice_event'];
begin
  for r in
    select p.oid::regprocedure as sig, p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = any (internal_only || user_only || public_link)
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
    execute format('grant execute on function %s to service_role', r.sig);
    if r.proname = any (user_only) then
      execute format('grant execute on function %s to authenticated', r.sig);
    elsif r.proname = any (public_link) then
      execute format('grant execute on function %s to anon, authenticated', r.sig);
    end if;
  end loop;
end $$;

-- Trigger functions are not meant to be called directly at all.
do $$
declare r record;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prorettype = 'trigger'::regtype
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
  end loop;
end $$;
