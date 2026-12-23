-- Regular costs and salaries reach the books.
--
--   expenses.source / source_id / source_period   which schedule or payroll month wrote an expense. Unique, so
--                              a period is never recorded twice.
--   recurring_expenses         rent, electricity, subscriptions… Finance roles write it. Raqimo records the
--                              expense on its day and reminds managers a few days before.
--   os_recurring_expense_post(id)   records every due period of one schedule (on create, on resume, daily).
--   expense_recurring_run()    service role, from /jobs/run-daily.
--   payslips → expenses        paid salaries become ONE expense per month. Never one per person: accountants
--                              and viewers read expenses but may not see what each employee earns.

alter table public.expenses add column if not exists source text check (source in ('recurring', 'payroll'));
alter table public.expenses add column if not exists source_id uuid;
alter table public.expenses add column if not exists source_period date;
create unique index if not exists expenses_source_uq on public.expenses (source, source_id, source_period) where source is not null;

create table if not exists public.recurring_expenses (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 120),
  category text not null default 'other' check (length(trim(category)) between 1 and 60),
  amount numeric(14,2) not null check (amount > 0),
  frequency text not null default 'monthly' check (frequency in ('weekly','monthly','quarterly','yearly')),
  start_date date not null,
  end_date date,
  occurrences int not null default 0,
  next_run_date date not null,
  remind_days int not null default 3 check (remind_days between 0 and 30),
  reminded_for date,
  status text not null default 'active' check (status in ('active','paused','ended')),
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists recurring_expenses_due_idx on public.recurring_expenses (next_run_date) where status = 'active';
create index if not exists recurring_expenses_business_idx on public.recurring_expenses (business_id, status);

alter table public.recurring_expenses enable row level security;
revoke all on public.recurring_expenses from anon;
grant select, insert, update, delete on public.recurring_expenses to authenticated;
grant all on public.recurring_expenses to service_role;
drop policy if exists recurring_expenses_read on public.recurring_expenses;
create policy recurring_expenses_read on public.recurring_expenses for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']));
drop policy if exists recurring_expenses_write on public.recurring_expenses;
create policy recurring_expenses_write on public.recurring_expenses for all
  using (public.has_business_role(business_id, array['owner','admin','accountant']))
  with check (public.has_business_role(business_id, array['owner','admin','accountant']));

-- The schedule's position belongs to Raqimo; a person sets what, how much and when.
create or replace function public.os_recurring_expense_guard()
returns trigger language plpgsql set search_path = public as $$
declare by_user boolean := auth.uid() is not null and pg_trigger_depth() <= 1;
begin
  if new.end_date is not null and new.end_date < new.start_date then
    raise exception 'The end date is before the start date.' using errcode = 'P0001', hint = 'invalid_range';
  end if;
  if tg_op = 'INSERT' then
    -- Up to a year back, so a business can bring its past rent in with one entry.
    if by_user and new.start_date < public.business_today() - 366 then
      raise exception 'Start within the last year or later.' using errcode = 'P0001', hint = 'invalid_range';
    end if;
    new.occurrences := 0; new.next_run_date := new.start_date; new.reminded_for := null; new.status := 'active';
    return new;
  end if;
  new.updated_at := now();
  if by_user then
    new.business_id := old.business_id; new.created_by := old.created_by; new.reminded_for := old.reminded_for;
    new.occurrences := old.occurrences; new.next_run_date := old.next_run_date;
    if old.status = 'ended' then
      raise exception 'This schedule has ended. Create a new one.' using errcode = 'P0001', hint = 'recurring_ended';
    end if;
    if new.status = 'ended' then
      raise exception 'Pause the schedule or delete it.' using errcode = 'P0001', hint = 'invalid_status';
    end if;
    if (new.start_date, new.frequency) is distinct from (old.start_date, old.frequency) then
      if old.occurrences > 0 then
        raise exception 'This cost was already recorded, so its dates are fixed. Delete it and add a new one.' using errcode = 'P0001', hint = 'recurring_started';
      end if;
      new.next_run_date := new.start_date;
    end if;
    -- Resuming never records the months it was paused.
    if old.status = 'paused' and new.status = 'active' then
      while new.next_run_date < public.business_today() loop
        new.occurrences := new.occurrences + 1;
        new.next_run_date := public.os_recurring_date(new.start_date, new.frequency, 1, new.occurrences);
      end loop;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists recurring_expenses_guard on public.recurring_expenses;
create trigger recurring_expenses_guard before insert or update on public.recurring_expenses
  for each row execute function public.os_recurring_expense_guard();

create or replace function public.os_recurring_expense_post(p_id uuid)
returns int language plpgsql security definer set search_path = public as $$
declare r public.recurring_expenses; n int := 0; v_k int; v_next date; v_cur public.currency_code; today date := public.business_today();
begin
  select * into r from public.recurring_expenses where id = p_id and status = 'active' for update skip locked;
  if not found then return 0; end if;
  select default_currency into v_cur from public.businesses where id = r.business_id;
  while r.status = 'active' and r.next_run_date <= today and n < 60 loop
    insert into public.expenses (business_id, category, description, amount, currency, spent_at, created_by, source, source_id, source_period)
    values (r.business_id, r.category, r.name, r.amount, coalesce(v_cur, 'EGP'), r.next_run_date, r.created_by, 'recurring', r.id, r.next_run_date)
    on conflict (source, source_id, source_period) where source is not null do nothing;
    n := n + 1;
    v_k := r.occurrences + 1;
    v_next := public.os_recurring_date(r.start_date, r.frequency, 1, v_k);
    update public.recurring_expenses set occurrences = v_k, next_run_date = v_next,
           status = case when r.end_date is not null and v_next > r.end_date then 'ended' else 'active' end
     where id = r.id returning * into r;
  end loop;
  return n;
end $$;
revoke all on function public.os_recurring_expense_post(uuid) from public, anon, authenticated;
grant execute on function public.os_recurring_expense_post(uuid) to service_role;

-- Something due today or earlier is recorded as soon as it is saved, not tomorrow morning.
create or replace function public.os_recurring_expense_due_now()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if pg_trigger_depth() <= 1 and new.status = 'active' and new.next_run_date <= public.business_today() then
    perform public.os_recurring_expense_post(new.id);
  end if;
  return null;
end $$;
drop trigger if exists recurring_expenses_due_now on public.recurring_expenses;
create trigger recurring_expenses_due_now after insert or update on public.recurring_expenses
  for each row execute function public.os_recurring_expense_due_now();

create or replace function public.expense_recurring_run(p_limit int default 500)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r record; n_posted int := 0; n_reminded int := 0; n_failed int := 0; today date := public.business_today();
begin
  for r in select e.id, e.business_id, e.name, e.amount, b.default_currency::text as cur
             from public.recurring_expenses e join public.businesses b on b.id = e.business_id
            where e.status = 'active' and e.next_run_date <= today order by e.next_run_date limit greatest(1, least(p_limit, 2000)) loop
    begin
      n_posted := n_posted + public.os_recurring_expense_post(r.id);
      perform public.os_notify_managers(r.business_id, 'general',
        r.name || ' was recorded', 'تم تسجيل ' || r.name,
        to_char(r.amount, 'FM999,999,999,990.00') || ' ' || coalesce(r.cur, 'EGP') || ' is in this month''s expenses. Edit it if the bill was different.',
        to_char(r.amount, 'FM999,999,999,990.00') || ' ' || coalesce(r.cur, 'EGP') || ' ضمن مصروفات هذا الشهر. عدّله إذا اختلفت الفاتورة.',
        jsonb_build_object('route', 'expenses', 'entity_id', r.id));
    exception when others then n_failed := n_failed + 1; end;
  end loop;
  for r in update public.recurring_expenses e set reminded_for = e.next_run_date
             from public.businesses b
            where b.id = e.business_id and e.status = 'active' and e.remind_days > 0 and e.next_run_date > today
              and e.next_run_date - e.remind_days <= today and e.reminded_for is distinct from e.next_run_date
           returning e.id, e.business_id, e.name, e.amount, e.next_run_date, b.default_currency::text as cur loop
    perform public.os_notify_managers(r.business_id, 'general',
      r.name || ' is due on ' || to_char(r.next_run_date, 'DD/MM'), r.name || ' مستحق يوم ' || to_char(r.next_run_date, 'DD/MM'),
      'Keep ' || to_char(r.amount, 'FM999,999,999,990.00') || ' ' || coalesce(r.cur, 'EGP') || ' ready.',
      'جهّز ' || to_char(r.amount, 'FM999,999,999,990.00') || ' ' || coalesce(r.cur, 'EGP') || '.',
      jsonb_build_object('route', 'expenses', 'entity_id', r.id));
    n_reminded := n_reminded + 1;
  end loop;
  return jsonb_build_object('posted', n_posted, 'reminded', n_reminded, 'failed', n_failed);
end $$;
revoke all on function public.expense_recurring_run(int) from public, anon, authenticated;
grant execute on function public.expense_recurring_run(int) to service_role;

-- ── Salaries ────────────────────────────────────────────────────────────────
-- The month's salary expense is always the sum of its paid payslips: add, correct or remove one and it follows.
create or replace function public.os_payroll_expense_sync(p_business uuid, p_month text)
returns void language plpgsql security definer set search_path = public as $$
declare v_sum numeric; v_n int; v_paid date; v_cur public.currency_code; v_period date := to_date(p_month || '-01', 'YYYY-MM-DD');
begin
  select coalesce(sum(net), 0), count(*), max(paid_at) into v_sum, v_n, v_paid
    from public.payslips where business_id = p_business and period_month = p_month and paid_at is not null;
  if v_sum <= 0 then
    delete from public.expenses where source = 'payroll' and source_id = p_business and source_period = v_period;
    return;
  end if;
  select default_currency into v_cur from public.businesses where id = p_business;
  if not found then return; end if;
  insert into public.expenses (business_id, category, description, amount, currency, spent_at, created_by, source, source_id, source_period)
  values (p_business, 'Salaries', 'Salaries ' || p_month || ' (' || v_n || ')', v_sum, coalesce(v_cur, 'EGP'), v_paid, auth.uid(), 'payroll', p_business, v_period)
  on conflict (source, source_id, source_period) where source is not null
  do update set amount = excluded.amount, description = excluded.description, spent_at = excluded.spent_at;
end $$;
revoke all on function public.os_payroll_expense_sync(uuid, text) from public, anon, authenticated;

create or replace function public.os_payslip_to_expense()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op <> 'INSERT' then
    -- A business being deleted takes its payslips with it: nothing left to keep in step.
    if exists (select 1 from public.businesses where id = old.business_id) then
      perform public.os_payroll_expense_sync(old.business_id, old.period_month);
    end if;
  end if;
  if tg_op <> 'DELETE' and (tg_op = 'INSERT' or new.period_month is distinct from old.period_month) then
    perform public.os_payroll_expense_sync(new.business_id, new.period_month);
  end if;
  return null;
end $$;
drop trigger if exists payslips_to_expense on public.payslips;
create trigger payslips_to_expense after insert or update or delete on public.payslips
  for each row execute function public.os_payslip_to_expense();

-- The salary total is corrected through payroll, and nobody labels an ordinary expense as Raqimo's.
create or replace function public.os_expense_source_guard()
returns trigger language plpgsql set search_path = public as $$
declare by_user boolean := auth.uid() is not null and pg_trigger_depth() <= 1;
begin
  if not by_user then return coalesce(new, old); end if;
  if tg_op = 'INSERT' then
    new.source := null; new.source_id := null; new.source_period := null;
    return new;
  end if;
  if old.source = 'payroll' and (tg_op = 'DELETE' or (new.amount, new.spent_at) is distinct from (old.amount, old.spent_at)) then
    raise exception 'This is the month''s salaries. Change it from Salaries.' using errcode = 'P0001', hint = 'expense_from_payroll';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  new.source := old.source; new.source_id := old.source_id; new.source_period := old.source_period;
  return new;
end $$;
drop trigger if exists expenses_source_guard on public.expenses;
create trigger expenses_source_guard before insert or update or delete on public.expenses
  for each row execute function public.os_expense_source_guard();
