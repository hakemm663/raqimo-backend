-- Phase C3 — Expense budgets and unusual-spend alerts.
--
--   expense_budgets            monthly limit per category (category null = all spending), in the business
--                              currency; alert_pct (50–100) = when to warn.
--   expense_budget_status()    spent / remaining / forecast / status per budget for a month (invoker, RLS).
--   expenses → budget alerts   an expense that pushes a budget past alert_pct (budget_warning) or past 100 %
--                              (budget_exceeded) tells owner/admins, once per budget per month per level.
--   expenses.unusual           set by Raqimo on insert: amount ≥ 3 × the category's median over the last
--                              180 days (needs 5+ earlier expenses). Owner/admins get expense_unusual.
-- Only expenses in the business currency count toward budgets and medians.

create table if not exists public.expense_budgets (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  category text check (category is null or length(trim(category)) between 1 and 60),
  amount numeric not null check (amount > 0),
  alert_pct int not null default 80 check (alert_pct between 50 and 100),
  active boolean not null default true,
  warned_month date,
  exceeded_month date,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists expense_budgets_category_uq on public.expense_budgets (business_id, coalesce(lower(trim(category)), '*'));
alter table public.expense_budgets enable row level security;
revoke all on public.expense_budgets from anon;
grant select, insert, update, delete on public.expense_budgets to authenticated;
grant all on public.expense_budgets to service_role;
drop policy if exists expense_budgets_read on public.expense_budgets;
create policy expense_budgets_read on public.expense_budgets for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']));
drop policy if exists expense_budgets_write on public.expense_budgets;
create policy expense_budgets_write on public.expense_budgets for all
  using (public.has_business_role(business_id, array['owner','admin','accountant']))
  with check (public.has_business_role(business_id, array['owner','admin','accountant']));

create or replace function public.os_expense_budget_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  new.category := nullif(trim(new.category), '');
  new.updated_at := now();
  if auth.uid() is not null and pg_trigger_depth() <= 1 then
    if tg_op = 'INSERT' then new.warned_month := null; new.exceeded_month := null;
    elsif new.amount is distinct from old.amount or new.alert_pct is distinct from old.alert_pct then
      new.warned_month := null; new.exceeded_month := null;   -- a new limit may alert again this month
    else new.warned_month := old.warned_month; new.exceeded_month := old.exceeded_month;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists expense_budgets_guard on public.expense_budgets;
create trigger expense_budgets_guard before insert or update on public.expense_budgets
  for each row execute function public.os_expense_budget_guard();

-- ── Status ───────────────────────────────────────────────────────────────────
create or replace function public.expense_budget_status(p_business_id uuid, p_month date default null)
returns jsonb language plpgsql stable security invoker set search_path = public as $$
declare
  v_month date := date_trunc('month', coalesce(p_month, public.business_today()))::date;
  v_end date := (date_trunc('month', coalesce(p_month, public.business_today())) + interval '1 month - 1 day')::date;
  v_today date := public.business_today();
  v_days int; v_elapsed int; v_cur text; r jsonb;
begin
  if not public.has_business_role(p_business_id, array['owner','admin','accountant','viewer']) then
    raise exception 'You do not have permission to view budgets.' using errcode = '42501';
  end if;
  select default_currency::text into v_cur from public.businesses where id = p_business_id;
  v_days := v_end - v_month + 1;
  v_elapsed := case when v_today < v_month then 0 when v_today > v_end then v_days else v_today - v_month + 1 end;
  with spend as (
    select lower(trim(category)) cat, sum(amount) amt from public.expenses
     where business_id = p_business_id and spent_at between v_month and v_end and currency::text = v_cur
     group by 1
  ), bl as (
    select b.id, b.category, b.amount, b.alert_pct, b.active,
           coalesce(case when b.category is null then (select sum(amt) from spend) else (select amt from spend where cat = lower(b.category)) end, 0) spent
      from public.expense_budgets b where b.business_id = p_business_id
  )
  select jsonb_build_object('month', v_month, 'currency', v_cur, 'daysInMonth', v_days, 'daysElapsed', v_elapsed,
    'budgets', coalesce(jsonb_agg(jsonb_build_object(
        'id', id, 'category', category, 'amount', amount, 'alertPct', alert_pct, 'active', active,
        'spent', spent, 'remaining', amount - spent, 'pct', round(100.0 * spent / amount, 1),
        'forecast', case when v_elapsed = 0 then 0 else round(spent * v_days / v_elapsed, 2) end,
        'status', case when spent > amount then 'exceeded' when spent >= amount * alert_pct / 100.0 then 'warning'
                       when v_elapsed > 0 and spent * v_days / v_elapsed > amount then 'on_track_to_exceed' else 'ok' end)
      order by category nulls first), '[]'::jsonb),
    'unbudgeted', coalesce((select jsonb_agg(jsonb_build_object('category', s.cat, 'spent', s.amt) order by s.amt desc)
        from spend s where not exists (select 1 from public.expense_budgets b where b.business_id = p_business_id and lower(b.category) = s.cat)), '[]'::jsonb))
    into r from bl;
  return r;
end $$;
revoke all on function public.expense_budget_status(uuid, date) from public, anon;
grant execute on function public.expense_budget_status(uuid, date) to authenticated, service_role;

-- ── Unusual expense flag (set on insert, by Raqimo) ──────────────────────────
alter table public.expenses add column if not exists unusual jsonb;

create or replace function public.os_expense_unusual()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_n int; v_median numeric; v_cur text;
begin
  if tg_op = 'UPDATE' then
    if auth.uid() is not null and pg_trigger_depth() <= 1 then new.unusual := old.unusual; end if;
    return new;
  end if;
  new.unusual := null;
  select default_currency::text into v_cur from public.businesses where id = new.business_id;
  if new.currency::text is distinct from v_cur then return new; end if;
  select count(*), percentile_cont(0.5) within group (order by amount) into v_n, v_median
    from public.expenses
   where business_id = new.business_id and lower(trim(category)) = lower(trim(new.category))
     and currency::text = v_cur and spent_at >= new.spent_at - 180 and spent_at <= new.spent_at;
  if v_n >= 5 and v_median > 0 and new.amount >= 3 * v_median then
    new.unusual := jsonb_build_object('median', round(v_median, 2), 'ratio', round(new.amount / v_median, 1), 'sample', v_n);
  end if;
  return new;
end $$;
drop trigger if exists expenses_unusual on public.expenses;
create trigger expenses_unusual before insert or update on public.expenses
  for each row execute function public.os_expense_unusual();

-- ── Alerts after the expense is saved ────────────────────────────────────────
create or replace function public.os_expense_alerts()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  b record; v_cur text; v_month date; v_end date; v_spent numeric;
begin
  if tg_op = 'INSERT' and new.unusual is not null then
    perform public.os_notify_managers(new.business_id, 'expense_unusual',
      'Unusual expense: ' || new.amount || ' ' || new.currency || ' on ' || new.category,
      'مصروف غير معتاد: ' || new.amount || ' ' || new.currency || ' على ' || new.category,
      (new.unusual->>'ratio') || '× your usual ' || new.category || ' spend. Check it is correct.',
      (new.unusual->>'ratio') || ' أضعاف المعتاد في ' || new.category || '. تأكد من صحته.',
      jsonb_build_object('route', 'expenses', 'entity_id', new.id, 'action', 'open_expense'));
  end if;

  v_month := date_trunc('month', new.spent_at)::date;
  if v_month <> date_trunc('month', public.business_today())::date then return new; end if;   -- only this month alerts
  v_end := (v_month + interval '1 month - 1 day')::date;
  select default_currency::text into v_cur from public.businesses where id = new.business_id;
  if new.currency::text is distinct from v_cur then return new; end if;

  for b in select * from public.expense_budgets
            where business_id = new.business_id and active
              and (category is null or lower(category) = lower(trim(new.category)))
            for update loop
    select coalesce(sum(amount), 0) into v_spent from public.expenses
     where business_id = new.business_id and spent_at between v_month and v_end and currency::text = v_cur
       and (b.category is null or lower(trim(category)) = lower(b.category));
    if v_spent > b.amount and b.exceeded_month is distinct from v_month then
      perform public.os_notify_managers(new.business_id, 'budget_exceeded',
        coalesce(b.category, 'Total spending') || ' budget exceeded', 'تم تجاوز ميزانية ' || coalesce(b.category, 'المصروفات'),
        'Spent ' || v_spent || ' of ' || b.amount || ' ' || v_cur || ' this month.',
        'تم صرف ' || v_spent || ' من ' || b.amount || ' ' || v_cur || ' هذا الشهر.',
        jsonb_build_object('route', 'budgets', 'entity_id', b.id, 'action', 'open_budgets'));
      update public.expense_budgets set exceeded_month = v_month, warned_month = v_month where id = b.id;
    elsif v_spent >= b.amount * b.alert_pct / 100.0 and v_spent <= b.amount and b.warned_month is distinct from v_month then
      perform public.os_notify_managers(new.business_id, 'budget_warning',
        coalesce(b.category, 'Total spending') || ' budget at ' || round(100.0 * v_spent / b.amount) || '%',
        'ميزانية ' || coalesce(b.category, 'المصروفات') || ' عند ' || round(100.0 * v_spent / b.amount) || '٪',
        'Spent ' || v_spent || ' of ' || b.amount || ' ' || v_cur || ' with ' || (v_end - public.business_today()) || ' day(s) left.',
        'تم صرف ' || v_spent || ' من ' || b.amount || ' ' || v_cur || ' ومتبقٍ ' || (v_end - public.business_today()) || ' يوم.',
        jsonb_build_object('route', 'budgets', 'entity_id', b.id, 'action', 'open_budgets'));
      update public.expense_budgets set warned_month = v_month where id = b.id;
    end if;
  end loop;
  return new;
end $$;
drop trigger if exists expenses_alerts on public.expenses;
create trigger expenses_alerts after insert or update of amount, category, spent_at, currency on public.expenses
  for each row execute function public.os_expense_alerts();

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
                  'invoice_recurring_created', 'invoice_recurring_failed',
                  'budget_warning', 'budget_exceeded', 'expense_unusual'));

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
                                  'invoice_recurring_created','invoice_recurring_failed',
                                  'budget_warning','budget_exceeded','expense_unusual')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;
