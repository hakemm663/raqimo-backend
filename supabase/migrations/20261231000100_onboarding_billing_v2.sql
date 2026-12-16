-- Phase I + Phase I-B: Business Onboarding State & Billing Plans V2
--
-- Changes:
--   1. Add onboarding_skipped_steps to businesses
--   2. Auto-create 7-day trial subscription on business creation
--   3. Update effective_plan to handle trial/starter/pro/business
--   4. Update invoice_quota to handle new plan limits (starter=50, others unlimited)
--   5. Plans: trial (free 7d), starter (799 EGP), pro (1199 EGP), business (2999 EGP)
--      (old 'free' plan rows kept for backward compat but no longer sold)

-- ─── 1. Onboarding skipped steps ─────────────────────────────────────────────
alter table public.businesses
  add column if not exists onboarding_skipped_steps text[] not null default '{}';

-- ─── 2. Trial subscription on business creation ───────────────────────────────
create or replace function public.create_trial_subscription()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.subscriptions (business_id, plan, status, current_period_start, current_period_end)
  values (new.id, 'trial', 'trialing', now(), now() + interval '7 days')
  on conflict (business_id) do nothing;
  return new;
end $$;

drop trigger if exists businesses_create_trial on public.businesses;
create trigger businesses_create_trial
  after insert on public.businesses
  for each row execute function public.create_trial_subscription();

-- Back-fill: existing businesses without any subscription get a past trial
-- (they won't lose access immediately — the app treats missing sub as 'free'
--  for backward compat; owners can subscribe at any time).
insert into public.subscriptions (business_id, plan, status, current_period_start, current_period_end)
select b.id, 'free', 'active', b.created_at, null
from public.businesses b
where not exists (select 1 from public.subscriptions s where s.business_id = b.id)
on conflict (business_id) do nothing;

-- ─── 3. Updated effective_plan ────────────────────────────────────────────────
-- Now also returns 'expired' for businesses whose trial ended and who have no paid plan.
create or replace function public.effective_plan(p_business_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((
    select s.plan
      from public.subscriptions s
     where s.business_id = p_business_id
       and s.status in ('active', 'trialing')
       and (s.current_period_end is null or s.current_period_end > now())
     order by
       case s.plan
         when 'business' then 1
         when 'pro'      then 2
         when 'starter'  then 3
         when 'trial'    then 4
         when 'free'     then 5  -- backward compat
         else 6
       end
     limit 1
  ), 'expired');
$$;

-- ─── 4. Updated invoice_quota ─────────────────────────────────────────────────
create or replace function public.invoice_quota(p_business_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_joined  timestamptz;
  v_months  int;
  v_start   timestamptz;
  v_plan    text;
  v_limit   int;
  v_used    int;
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
  v_limit := case
    when v_plan = 'free'    then 10   -- backward compat
    when v_plan = 'starter' then 50
    else null                          -- trial, pro, business = unlimited
  end;

  select count(*) into v_used
    from public.invoices
   where business_id = p_business_id
     and status <> 'void'
     and created_at >= v_start;

  return jsonb_build_object(
    'plan', v_plan,
    'limit', v_limit,
    'used', v_used,
    'remaining', case when v_limit is null then null else greatest(v_limit - v_used, 0) end,
    'window_start', v_start,
    'resets_at', v_joined + make_interval(months => v_months + 1)
  );
end $$;

-- ─── 5. Grant the new trigger function ──────────────────────────────────────
-- (create_trial_subscription is SECURITY DEFINER, so no additional grants needed)
