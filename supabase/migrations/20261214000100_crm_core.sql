-- Raqimo — CRM core: companies, lead qualification, conversion, overview.
-- Leads and contacts are rows in public.customers (lifecycle_stage), so a lead
-- that buys becomes the same customer that invoices and payments point to.

-- ── Companies ───────────────────────────────────────────────────────────────
create table if not exists public.companies (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 160),
  industry text check (industry is null or length(industry) <= 80),
  website text check (website is null or length(website) <= 200),
  phone text check (phone is null or length(phone) <= 40),
  email text check (email is null or length(email) <= 160),
  city text check (city is null or length(city) <= 80),
  notes text check (notes is null or length(notes) <= 2000),
  owner_user_id uuid references auth.users(id) on delete set null,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists companies_name_uq on public.companies (business_id, lower(trim(name)));
alter table public.companies enable row level security;

drop policy if exists companies_read on public.companies;
create policy companies_read on public.companies for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales']));
drop policy if exists companies_write on public.companies;
create policy companies_write on public.companies for all
  using (public.has_business_role(business_id, array['owner','admin','sales']))
  with check (public.has_business_role(business_id, array['owner','admin','sales']));
grant select, insert, update, delete on public.companies to authenticated;

drop trigger if exists companies_touch on public.companies;
create trigger companies_touch before update on public.companies for each row execute function public.touch_updated_at();
drop trigger if exists companies_refs_guard on public.companies;
create trigger companies_refs_guard before insert or update on public.companies for each row execute function public.os_refs_guard();

-- ── Lead + contact fields ───────────────────────────────────────────────────
alter table public.customers add column if not exists company_id uuid references public.companies(id) on delete set null;
alter table public.customers add column if not exists job_title text;
alter table public.customers add column if not exists lead_status text;
alter table public.customers add column if not exists estimated_value numeric;
alter table public.customers add column if not exists last_contacted_at timestamptz;
alter table public.customers add column if not exists converted_at timestamptz;
do $$ begin
  alter table public.customers add constraint customers_lead_status_chk
    check (lead_status is null or lead_status in ('new','contacted','qualified','unqualified'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.customers add constraint customers_estimated_value_chk check (estimated_value is null or estimated_value >= 0);
exception when duplicate_object then null; end $$;
create index if not exists customers_company_idx on public.customers (business_id, company_id);

alter table public.deals add column if not exists company_id uuid references public.companies(id) on delete set null;
alter table public.activities add column if not exists company_id uuid references public.companies(id) on delete set null;
create index if not exists deals_company_idx on public.deals (business_id, company_id);

-- A company link must point inside the same business.
create or replace function public.os_company_ref_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.company_id is not null and not exists (
    select 1 from public.companies c where c.id = new.company_id and c.business_id = new.business_id) then
    raise exception 'That company belongs to another business' using errcode = 'P0001', hint = 'cross_business_reference';
  end if;
  return new;
end $$;
do $$ declare t text; begin
  foreach t in array array['customers','deals','activities'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_company_guard', t);
    execute format('create trigger %I before insert or update of company_id on public.%I for each row execute function public.os_company_ref_guard()', t || '_company_guard', t);
  end loop;
end $$;

-- A new lead starts as "new"; a contact that is no longer a lead keeps its history.
create or replace function public.os_lead_defaults()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.lifecycle_stage = 'lead' and new.lead_status is null then new.lead_status := 'new'; end if;
  if new.lifecycle_stage in ('prospect','customer') and new.converted_at is null
     and (tg_op = 'UPDATE' and old.lifecycle_stage = 'lead') then
    new.converted_at := now();
  end if;
  return new;
end $$;
drop trigger if exists customers_lead_defaults on public.customers;
create trigger customers_lead_defaults before insert or update of lifecycle_stage, lead_status on public.customers
  for each row execute function public.os_lead_defaults();

-- Logging a call/meeting/email/WhatsApp stamps "last contacted" and moves a new lead to contacted.
create or replace function public.os_activity_touch_contact()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.customer_id is not null and new.kind in ('call','meeting','email','whatsapp')
     and new.done_at is not null and (tg_op = 'INSERT' or old.done_at is null) then
    update public.customers
       set last_contacted_at = new.done_at,
           lead_status = case when lifecycle_stage = 'lead' and lead_status = 'new' then 'contacted' else lead_status end
     where id = new.customer_id and business_id = new.business_id;
  end if;
  return new;
end $$;
drop trigger if exists activities_touch_contact on public.activities;
create trigger activities_touch_contact after insert or update of done_at on public.activities
  for each row execute function public.os_activity_touch_contact();

-- ── Convert a lead: qualify it, link/create its company, open a deal ────────
create or replace function public.crm_convert_lead(
  p_business_id uuid, p_customer_id uuid, p_company_name text default null,
  p_deal_title text default null, p_deal_value numeric default null, p_expected_close date default null)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare c public.customers; v_company uuid; v_deal uuid; v_cur text;
begin
  if not public.has_business_role(p_business_id, array['owner','admin','sales']) then
    raise exception 'You do not have permission to convert leads.' using errcode = '42501';
  end if;
  select * into c from public.customers where id = p_customer_id and business_id = p_business_id for update;
  if not found then raise exception 'Lead not found' using errcode = 'P0001', hint = 'not_found'; end if;
  if c.lifecycle_stage not in ('lead','prospect') then
    raise exception 'This contact is already a customer' using errcode = 'P0001', hint = 'already_converted';
  end if;
  if c.lead_status = 'unqualified' then
    raise exception 'Re-open this lead before converting it' using errcode = 'P0001', hint = 'lead_unqualified';
  end if;

  v_company := c.company_id;
  if nullif(trim(coalesce(p_company_name, c.company, '')), '') is not null and v_company is null then
    insert into public.companies (business_id, name, owner_user_id)
    values (p_business_id, trim(coalesce(p_company_name, c.company)), coalesce(c.owner_user_id, auth.uid()))
    on conflict (business_id, lower(trim(name))) do update set updated_at = now()
    returning id into v_company;
  end if;

  update public.customers
     set lifecycle_stage = 'prospect', lead_status = 'qualified', company_id = v_company,
         company = coalesce(nullif(trim(p_company_name), ''), company),
         converted_at = coalesce(converted_at, now())
   where id = c.id;

  if nullif(trim(coalesce(p_deal_title, '')), '') is not null then
    select coalesce(b.default_currency::text, 'EGP') into v_cur from public.businesses b where b.id = p_business_id;
    insert into public.deals (business_id, customer_id, company_id, title, value, currency_code, stage, probability,
                              expected_close, source, owner_user_id)
    values (p_business_id, c.id, v_company, trim(p_deal_title), coalesce(p_deal_value, c.estimated_value, 0),
            coalesce(v_cur, 'EGP'), 'qualified', 25, p_expected_close, c.source, coalesce(c.owner_user_id, auth.uid()))
    returning id into v_deal;
  end if;
  return jsonb_build_object('customerId', c.id, 'companyId', v_company, 'dealId', v_deal);
end $$;
revoke all on function public.crm_convert_lead(uuid, uuid, text, text, numeric, date) from public, anon;
grant execute on function public.crm_convert_lead(uuid, uuid, text, text, numeric, date) to authenticated;

-- ── Overview: what a sales owner needs to know this morning ─────────────────
create or replace function public.crm_overview(p_business_id uuid)
returns jsonb language plpgsql stable security invoker set search_path = public as $$
declare
  v_today date := public.business_today();
  v_month_start timestamptz := (date_trunc('month', v_today::timestamp) at time zone 'Africa/Cairo');
  v_day_start timestamptz := (v_today::timestamp at time zone 'Africa/Cairo');
  r jsonb;
begin
  if not public.has_business_role(p_business_id, array['owner','admin','accountant','viewer','sales']) then
    raise exception 'You do not have permission to view sales.' using errcode = '42501';
  end if;
  select jsonb_build_object(
    'leads', (select jsonb_build_object(
        'open', count(*) filter (where lifecycle_stage = 'lead' and lead_status <> 'unqualified'),
        'new', count(*) filter (where lifecycle_stage = 'lead' and lead_status = 'new'),
        'contacted', count(*) filter (where lifecycle_stage = 'lead' and lead_status = 'contacted'),
        'qualified', count(*) filter (where lifecycle_stage = 'lead' and lead_status = 'qualified'),
        'unqualified', count(*) filter (where lifecycle_stage = 'lead' and lead_status = 'unqualified'),
        'addedThisMonth', count(*) filter (where lead_status is not null and created_at >= v_month_start),
        'convertedThisMonth', count(*) filter (where converted_at >= v_month_start),
        'uncontacted', count(*) filter (where lifecycle_stage = 'lead' and lead_status = 'new' and last_contacted_at is null
                                        and created_at < now() - interval '2 days'))
      from public.customers where business_id = p_business_id),
    'conversionRate', (select case when count(*) = 0 then null
                                   else round(100.0 * count(*) filter (where converted_at is not null) / count(*), 1) end
                         from public.customers where business_id = p_business_id and lead_status is not null),
    'sources', coalesce((select jsonb_agg(s order by (s->>'leads')::int desc) from (
        select jsonb_build_object('source', coalesce(nullif(c.source, ''), 'unknown'), 'leads', count(*),
               'converted', count(*) filter (where c.converted_at is not null),
               'wonValue', coalesce((select sum(d.value) from public.deals d where d.business_id = p_business_id
                                       and d.stage = 'won' and coalesce(nullif(d.source, ''), 'unknown') = coalesce(nullif(c.source, ''), 'unknown')), 0)) s
          from public.customers c where c.business_id = p_business_id and c.lead_status is not null
         group by coalesce(nullif(c.source, ''), 'unknown')) x), '[]'::jsonb),
    'pipeline', (select jsonb_build_object(
        'openCount', count(*) filter (where stage not in ('won','lost')),
        'openValue', coalesce(sum(value) filter (where stage not in ('won','lost')), 0),
        'weighted', coalesce(round(sum(value * probability / 100.0) filter (where stage not in ('won','lost')), 2), 0),
        'wonThisMonth', count(*) filter (where stage = 'won' and won_at >= v_month_start),
        'wonValueThisMonth', coalesce(sum(value) filter (where stage = 'won' and won_at >= v_month_start), 0),
        'lostThisMonth', count(*) filter (where stage = 'lost' and updated_at >= v_month_start),
        'winRate', case when count(*) filter (where stage in ('won','lost')) = 0 then null
                        else round(100.0 * count(*) filter (where stage = 'won') / count(*) filter (where stage in ('won','lost')), 1) end,
        'closingThisMonth', count(*) filter (where stage not in ('won','lost') and expected_close <= (date_trunc('month', v_today::timestamp) + interval '1 month - 1 day')::date),
        'overdueClose', count(*) filter (where stage not in ('won','lost') and expected_close < v_today),
        'stale', count(*) filter (where stage not in ('won','lost') and not exists (
            select 1 from public.activities a where a.deal_id = deals.id and a.created_at > now() - interval '14 days')
            and updated_at < now() - interval '14 days'))
      from public.deals where business_id = p_business_id),
    'stages', coalesce((select jsonb_agg(jsonb_build_object('stage', s.stage, 'count', coalesce(x.n, 0), 'value', coalesce(x.v, 0)) order by s.ord)
        from (values ('new',1),('qualified',2),('proposal',3),('negotiation',4),('won',5),('lost',6)) s(stage, ord)
        left join (select stage, count(*) n, sum(value) v from public.deals where business_id = p_business_id group by stage) x
          on x.stage = s.stage), '[]'::jsonb),
    'followUps', (select jsonb_build_object(
        'overdue', count(*) filter (where done_at is null and due_at < v_day_start),
        'today', count(*) filter (where done_at is null and due_at >= v_day_start and due_at < v_day_start + interval '1 day'),
        'next7', count(*) filter (where done_at is null and due_at >= v_day_start + interval '1 day' and due_at < v_day_start + interval '8 days'),
        'doneThisMonth', count(*) filter (where done_at >= v_month_start))
      from public.activities where business_id = p_business_id),
    'topDeals', coalesce((select jsonb_agg(t) from (
        select d.id, d.title, d.value, d.currency_code, d.stage, d.probability, d.expected_close,
               c.name as customer_name
          from public.deals d left join public.customers c on c.id = d.customer_id
         where d.business_id = p_business_id and d.stage not in ('won','lost')
         order by d.value desc, d.updated_at desc limit 5) t), '[]'::jsonb),
    'asOf', v_today
  ) into r;
  return r;
end $$;
revoke all on function public.crm_overview(uuid) from public, anon;
grant execute on function public.crm_overview(uuid) to authenticated;
