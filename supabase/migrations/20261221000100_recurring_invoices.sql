-- Phase C1 — Recurring invoices.
--
--   recurring_invoices        a template (customer, items, VAT, discount, schedule). Finance roles write it.
--   invoices.recurring_id / recurring_period   which template + period produced an invoice; unique, so a
--                             period is never invoiced twice (retries, overlapping job runs).
--   invoice_recurring_run()   service role, from /jobs/run-daily: creates the due invoices through
--                             api_create_invoice (same totals, VAT, numbering and free-plan rule as a person),
--                             advances the schedule from the start date (no month-end drift), ends it at
--                             end_date / max_occurrences, and tells owner/admins.

create table if not exists public.recurring_invoices (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 120),
  currency public.currency_code,                           -- null → the business currency at run time
  items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 100),
  vat_rate numeric check (vat_rate between 0 and 100),     -- null → the business default
  discount_amount numeric not null default 0 check (discount_amount >= 0),
  notes text check (length(notes) <= 2000),
  frequency text not null check (frequency in ('weekly','monthly','quarterly','yearly')),
  interval_count int not null default 1 check (interval_count between 1 and 12),
  start_date date not null,
  end_date date,
  max_occurrences int check (max_occurrences between 1 and 1000),
  occurrences int not null default 0,
  next_run_date date not null,
  issue_as text not null default 'sent' check (issue_as in ('draft','sent')),
  due_days int not null default 14 check (due_days between 0 and 365),
  status text not null default 'active' check (status in ('active','paused','ended')),
  last_invoice_id uuid references public.invoices(id) on delete set null,
  last_run_at timestamptz,
  last_error text,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists recurring_invoices_due_idx on public.recurring_invoices (next_run_date) where status = 'active';
create index if not exists recurring_invoices_business_idx on public.recurring_invoices (business_id, status);

alter table public.invoices add column if not exists recurring_id uuid references public.recurring_invoices(id) on delete set null;
alter table public.invoices add column if not exists recurring_period date;
create unique index if not exists invoices_recurring_period_uq on public.invoices (recurring_id, recurring_period) where recurring_id is not null;

alter table public.recurring_invoices enable row level security;
revoke all on public.recurring_invoices from anon;
grant select, insert, update, delete on public.recurring_invoices to authenticated;
grant all on public.recurring_invoices to service_role;
drop policy if exists recurring_invoices_read on public.recurring_invoices;
create policy recurring_invoices_read on public.recurring_invoices for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']));
drop policy if exists recurring_invoices_write on public.recurring_invoices;
create policy recurring_invoices_write on public.recurring_invoices for all
  using (public.has_business_role(business_id, array['owner','admin','accountant']))
  with check (public.has_business_role(business_id, array['owner','admin','accountant']));

-- Date of occurrence k (0-based), always counted from the start date: Jan 31 → Feb 28 → Mar 31.
create or replace function public.os_recurring_date(p_start date, p_frequency text, p_n int, p_k int)
returns date language sql immutable set search_path = '' as $$
  select (p_start + case p_frequency
      when 'weekly' then make_interval(days => 7 * p_n * p_k)
      when 'monthly' then make_interval(months => p_n * p_k)
      when 'quarterly' then make_interval(months => 3 * p_n * p_k)
      else make_interval(years => p_n * p_k) end)::date;
$$;

-- Shape + schedule rules. The run fields belong to Raqimo.
create or replace function public.os_recurring_invoice_guard()
returns trigger language plpgsql set search_path = public as $$
declare it jsonb; by_user boolean := auth.uid() is not null and pg_trigger_depth() <= 1;
begin
  if not exists (select 1 from public.customers where id = new.customer_id and business_id = new.business_id) then
    raise exception 'That customer does not belong to this business.' using errcode = 'P0001', hint = 'not_found';
  end if;
  for it in select * from jsonb_array_elements(new.items) loop
    if jsonb_typeof(it) <> 'object' or length(trim(coalesce(it->>'description', ''))) not between 1 and 500
       or coalesce((it->>'quantity')::numeric, 0) <= 0 or coalesce((it->>'unit_price')::numeric, -1) < 0 then
      raise exception 'Each line needs a description, a quantity above 0 and a price of 0 or more.' using errcode = 'P0001', hint = 'recurring_invalid_items';
    end if;
  end loop;
  if new.end_date is not null and new.end_date < new.start_date then
    raise exception 'The end date is before the start date.' using errcode = 'P0001', hint = 'invalid_range';
  end if;

  if tg_op = 'INSERT' then
    if by_user and new.start_date < public.business_today() then
      raise exception 'Start today or later.' using errcode = 'P0001', hint = 'invalid_range';
    end if;
    new.occurrences := 0; new.next_run_date := new.start_date; new.last_invoice_id := null;
    new.last_run_at := null; new.last_error := null;
    if new.status = 'ended' then new.status := 'active'; end if;
    return new;
  end if;

  new.updated_at := now();
  if by_user then
    new.occurrences := old.occurrences; new.last_invoice_id := old.last_invoice_id;
    new.last_run_at := old.last_run_at; new.last_error := old.last_error; new.created_by := old.created_by;
    if old.status = 'ended' and new.status <> 'ended' then
      raise exception 'This schedule has ended. Create a new one.' using errcode = 'P0001', hint = 'recurring_ended';
    end if;
    if new.status = 'ended' and old.status <> 'ended' then
      raise exception 'Pause the schedule or delete it.' using errcode = 'P0001', hint = 'invalid_status';
    end if;
    if (new.start_date, new.frequency, new.interval_count) is distinct from (old.start_date, old.frequency, old.interval_count) then
      if old.occurrences > 0 and new.start_date is distinct from old.start_date then
        raise exception 'The first invoice was already issued, so the start date is fixed.' using errcode = 'P0001', hint = 'recurring_started';
      end if;
      if old.occurrences = 0 and new.start_date < public.business_today() then
        raise exception 'Start today or later.' using errcode = 'P0001', hint = 'invalid_range';
      end if;
      new.next_run_date := public.os_recurring_date(new.start_date, new.frequency, new.interval_count, new.occurrences);
    else
      new.next_run_date := old.next_run_date;
    end if;
    -- Resuming never back-fills missed periods: skip to the next date from today.
    if old.status = 'paused' and new.status = 'active' then
      while new.next_run_date < public.business_today() loop
        new.occurrences := new.occurrences + 1;
        new.next_run_date := public.os_recurring_date(new.start_date, new.frequency, new.interval_count, new.occurrences);
      end loop;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists recurring_invoices_guard on public.recurring_invoices;
create trigger recurring_invoices_guard before insert or update on public.recurring_invoices
  for each row execute function public.os_recurring_invoice_guard();

-- ── Notification types ───────────────────────────────────────────────────────
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('invoice_viewed', 'payment_received', 'overdue_alert', 'installment_due', 'subscription_activated',
                  'account_health', 'invoice_created', 'overdue_digest', 'general',
                  'order_new', 'order_cancelled', 'delivery_assigned', 'delivery_delivered', 'delivery_failed',
                  'deliveries_stuck', 'task_assigned', 'task_done', 'tasks_due', 'deal_won', 'followup_assigned',
                  'followups_due', 'leave_requested', 'leave_approved', 'leave_rejected', 'leave_pending', 'stock_low',
                  'team_joined', 'task_mention', 'task_comment', 'conversation_assigned', 'inbox_sla_breached',
                  'channel_error', 'channel_token_expiring', 'deals_stale', 'followups_overdue',
                  'invoice_recurring_created', 'invoice_recurring_failed'));

create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low',
                                  'task_mention','task_comment','conversation_assigned','inbox_sla_breached',
                                  'channel_error','channel_token_expiring','deals_stale','followups_overdue',
                                  'invoice_recurring_created','invoice_recurring_failed')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

-- ── The run (service role) ───────────────────────────────────────────────────
create or replace function public.invoice_recurring_run(p_limit int default 200)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r public.recurring_invoices; v_id uuid; v_period date; v_next date; v_k int; v_status text;
  v_num text; v_total numeric; v_cur text; v_msg text; v_hint text;
  n_created int := 0; n_failed int := 0; n_skipped int := 0;
  today date := public.business_today();
begin
  for r in select * from public.recurring_invoices
            where status = 'active' and next_run_date <= today
            order by next_run_date limit greatest(1, least(p_limit, 1000))
            for update skip locked loop
    v_period := r.next_run_date;
    v_k := r.occurrences + 1;
    v_next := public.os_recurring_date(r.start_date, r.frequency, r.interval_count, v_k);
    v_status := case when (r.max_occurrences is not null and v_k >= r.max_occurrences)
                       or (r.end_date is not null and v_next > r.end_date) then 'ended' else 'active' end;
    begin
      if exists (select 1 from public.invoices where recurring_id = r.id and recurring_period = v_period) then
        n_skipped := n_skipped + 1;
        v_id := null;
      else
        v_id := public.api_create_invoice(r.business_id, jsonb_strip_nulls(jsonb_build_object(
            'customer_id', r.customer_id, 'status', r.issue_as, 'currency', r.currency,
            'issue_date', v_period, 'due_date', v_period + r.due_days,
            'discount_amount', r.discount_amount, 'vat_rate', r.vat_rate, 'notes', r.notes)), r.items);
        update public.invoices set recurring_id = r.id, recurring_period = v_period, created_by = r.created_by where id = v_id;
        if r.issue_as = 'sent' then
          insert into public.invoice_events (business_id, invoice_id, type, channel, meta)
          values (r.business_id, v_id, 'sent', 'system', jsonb_build_object('recurring_id', r.id));
        end if;
        select invoice_number, total, currency::text into v_num, v_total, v_cur from public.invoices where id = v_id;
        perform public.os_notify_managers(r.business_id, 'invoice_recurring_created',
          'Recurring invoice ' || v_num || ' created', 'تم إنشاء الفاتورة الدورية ' || v_num,
          r.name || ': ' || v_total || ' ' || v_cur || case when r.issue_as = 'draft' then '. Review and send it.' else '. Share it with your customer.' end,
          r.name || ': ' || v_total || ' ' || v_cur || case when r.issue_as = 'draft' then '. راجعها وأرسلها.' else '. شاركها مع عميلك.' end,
          jsonb_build_object('route', 'invoices', 'entity_id', v_id, 'action', 'open_invoice'));
        n_created := n_created + 1;
      end if;
      update public.recurring_invoices set occurrences = v_k, next_run_date = v_next, status = v_status,
             last_invoice_id = coalesce(v_id, last_invoice_id), last_run_at = now(), last_error = null
       where id = r.id;
    exception when others then
      get stacked diagnostics v_msg = message_text, v_hint = pg_exception_hint;
      -- Our own rule messages are safe to show; anything else stays generic.
      v_msg := case when sqlstate = 'P0001' then left(v_msg, 300) else 'Raqimo could not create this invoice.' end;
      if r.last_error is distinct from v_msg then
        perform public.os_notify_managers(r.business_id, 'invoice_recurring_failed',
          'Recurring invoice not created', 'لم يتم إنشاء الفاتورة الدورية',
          r.name || ': ' || v_msg, r.name || ': ' || v_msg,
          jsonb_build_object('route', 'recurring_invoices', 'entity_id', r.id, 'action', 'open_recurring', 'reason', coalesce(v_hint, 'error')));
      end if;
      update public.recurring_invoices set last_error = v_msg, last_run_at = now() where id = r.id;
      n_failed := n_failed + 1;
    end;
  end loop;
  return jsonb_build_object('created', n_created, 'failed', n_failed, 'skipped', n_skipped);
end $$;
revoke all on function public.invoice_recurring_run(int) from public, anon, authenticated;
grant execute on function public.invoice_recurring_run(int) to service_role;
