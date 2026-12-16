-- Phase E: HR payroll basics.
-- • employees gains base_salary, pay_cycle and bank_account (nullable; no data change).
-- • payslips table: one row per employee per period; unique (business_id, employee_id, period_month).
-- • RLS: managers (owner/admin) see all; employees see only their own.
-- • payroll_summary(uuid) RPC: total gross/net for the current month per employee (admin-only, INVOKER).

-- ─── 1. Employee compensation fields ────────────────────────────────────────
alter table public.employees
  add column if not exists base_salary   numeric(14,2) check (base_salary is null or base_salary >= 0),
  add column if not exists pay_cycle     text          check (pay_cycle is null or pay_cycle in ('monthly','biweekly','weekly')),
  add column if not exists bank_account  text          check (bank_account is null or char_length(bank_account) <= 60);

-- ─── 2. Payslips ─────────────────────────────────────────────────────────────
create table if not exists public.payslips (
  id           uuid      primary key default gen_random_uuid(),
  business_id  uuid      not null references public.businesses(id) on delete cascade,
  employee_id  uuid      not null references public.employees(id)  on delete cascade,
  period_month text      not null check (period_month ~ '^\d{4}-\d{2}$'),
  gross        numeric(14,2) not null check (gross >= 0),
  deductions   numeric(14,2) not null default 0 check (deductions >= 0),
  net          numeric(14,2) generated always as (gross - deductions) stored,
  notes        text      check (notes is null or char_length(notes) <= 1000),
  paid_at      date,
  created_by   uuid      references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  unique (business_id, employee_id, period_month)
);
create index if not exists payslips_employee_idx on public.payslips (employee_id);
create index if not exists payslips_period_idx   on public.payslips (business_id, period_month);

-- Same-business guard.
create or replace function public.os_payslip_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not public.os_same_business('public.employees', new.employee_id, new.business_id) then
    raise exception 'That employee belongs to another business.' using errcode = 'P0001', hint = 'cross_business_reference';
  end if;
  if new.deductions > new.gross then
    raise exception 'Deductions cannot exceed gross pay.' using errcode = 'P0001', hint = 'payslip_deductions_exceed_gross';
  end if;
  return new;
end $$;
drop trigger if exists payslips_guard on public.payslips;
create trigger payslips_guard before insert or update on public.payslips
  for each row execute function public.os_payslip_guard();

-- ─── 3. RLS ──────────────────────────────────────────────────────────────────
alter table public.payslips enable row level security;

drop policy if exists payslips_manage on public.payslips;
create policy payslips_manage on public.payslips for all
  using  (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

drop policy if exists payslips_self_read on public.payslips;
create policy payslips_self_read on public.payslips for select using (
  exists (select 1 from public.employees e where e.id = employee_id and e.user_id = auth.uid()));

-- ─── 4. payroll_summary RPC ──────────────────────────────────────────────────
-- Returns one row per employee for a given month.
-- Runs as INVOKER so the caller's RLS applies (admin can see all, employee cannot call directly — no HR page exposes this to them).
create or replace function public.payroll_summary(
  p_business_id uuid,
  p_month       text default to_char(now() at time zone 'Africa/Cairo', 'YYYY-MM')
)
returns table (
  employee_id   uuid,
  full_name     text,
  job_title     text,
  base_salary   numeric,
  gross         numeric,
  deductions    numeric,
  net           numeric,
  paid_at       date,
  payslip_id    uuid
)
language sql security invoker set search_path = public as $$
  select
    e.id,
    e.full_name,
    e.job_title,
    e.base_salary,
    p.gross,
    p.deductions,
    p.net,
    p.paid_at,
    p.id
  from public.employees e
  left join public.payslips p
         on p.employee_id = e.id
        and p.period_month = p_month
        and p.business_id  = p_business_id
  where e.business_id = p_business_id
    and e.status = 'active'
  order by e.full_name;
$$;
revoke all on function public.payroll_summary(uuid, text) from public, anon;
grant execute on function public.payroll_summary(uuid, text) to authenticated, service_role;
