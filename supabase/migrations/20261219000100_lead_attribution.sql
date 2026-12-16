-- Phase B3 — Lead Ads → leads in seconds, with source attribution through to won-deal value.
--
--   lead_touches          every ad touch Meta tells us about (lead form, click-to-WhatsApp, click-to-Messenger).
--                         Written only by the webhook (service role); unique per (business, kind, external_id),
--                         so Meta's retries never create a second lead.
--   customers.source_*    FIRST touch: set once, by the first ad touch of a lead/prospect. Clients cannot write it.
--   customers.phone_key   normalised phone (same rule as phoneKey() in webhook-parse.ts) for dedupe.
--   ad_campaigns / ad_campaign_insights   daily spend per campaign, synced by /jobs/run-daily (ads_read).
--   marketing_attribution(business, from, to, group)   the report, computed here.
--
-- Attribution formula (documented in docs/API_CONTRACT.md):
--   cohort      = contacts created in [from, to] (business dates) that have a source
--   won value   = Σ value of the cohort's won deals in the business currency
--   revenue     = Σ total of the cohort's invoices (not draft/void/cancelled, business currency)
--                 issued on/after the contact's first ad touch
--   spend       = Σ campaign spend in [from, to] (campaign grouping only, business currency only)
--   CPL = spend / leads; ROAS = revenue / spend

-- ── Phone key ────────────────────────────────────────────────────────────────
create or replace function public.os_phone_key(p text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select case when length(d3) >= 8 then d3 end
    from (select case when d2 like '0%' and length(d2) = 11 then '20' || substr(d2, 2) else d2 end d3
            from (select case when d1 like '00%' then substr(d1, 3) else d1 end d2
                    from (select regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') d1) a) b) c;
$$;

alter table public.customers add column if not exists phone_key text
  generated always as (public.os_phone_key(phone)) stored;
create index if not exists customers_phone_key_idx on public.customers (business_id, phone_key) where phone_key is not null;
create index if not exists customers_email_lower_idx on public.customers (business_id, lower(email)) where email is not null;

-- ── First-touch attribution on contacts ──────────────────────────────────────
alter table public.customers add column if not exists source_campaign_id text;
alter table public.customers add column if not exists source_campaign text;
alter table public.customers add column if not exists source_adset_id text;
alter table public.customers add column if not exists source_ad_id text;
alter table public.customers add column if not exists source_ad text;
alter table public.customers add column if not exists source_touch_at timestamptz;
create index if not exists customers_source_campaign_idx on public.customers (business_id, source_campaign_id) where source_campaign_id is not null;

-- Attribution comes only from Meta (service role / Raqimo's own triggers).
create or replace function public.os_customer_attribution_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and pg_trigger_depth() <= 1 then
    if tg_op = 'INSERT' then
      if new.source_campaign_id is not null or new.source_campaign is not null or new.source_adset_id is not null
         or new.source_ad_id is not null or new.source_ad is not null or new.source_touch_at is not null then
        raise exception 'Ad attribution is set by Raqimo from Meta.' using errcode = 'P0001', hint = 'attribution_locked';
      end if;
    elsif (new.source_campaign_id, new.source_campaign, new.source_adset_id, new.source_ad_id, new.source_ad, new.source_touch_at)
          is distinct from (old.source_campaign_id, old.source_campaign, old.source_adset_id, old.source_ad_id, old.source_ad, old.source_touch_at) then
      raise exception 'Ad attribution is set by Raqimo from Meta.' using errcode = 'P0001', hint = 'attribution_locked';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists customers_attribution_guard on public.customers;
create trigger customers_attribution_guard before insert or update on public.customers
  for each row execute function public.os_customer_attribution_guard();

-- ── Touches ──────────────────────────────────────────────────────────────────
create table if not exists public.lead_touches (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete cascade,
  channel_id uuid references public.social_channels(id) on delete set null,
  kind text not null check (kind in ('lead_form','ctwa','messenger_ad')),
  platform text not null check (platform in ('facebook','instagram','whatsapp','messenger')),
  external_id text not null check (length(external_id) between 1 and 200),
  campaign_id text, campaign_name text,
  adset_id text, adset_name text,
  ad_id text, ad_name text,
  form_id text,
  headline text,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (business_id, kind, external_id)
);
create index if not exists lead_touches_customer_idx on public.lead_touches (customer_id, occurred_at);
create index if not exists lead_touches_campaign_idx on public.lead_touches (business_id, campaign_id, occurred_at);
alter table public.lead_touches enable row level security;
revoke all on public.lead_touches from anon, authenticated;
grant select on public.lead_touches to authenticated;
grant all on public.lead_touches to service_role;
drop policy if exists lead_touches_read on public.lead_touches;
create policy lead_touches_read on public.lead_touches for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales']));

-- A touch linked to a contact: record first touch; a lead-form lead gets an owner and a call due in 15 minutes.
create or replace function public.os_lead_touch_linked()
returns trigger language plpgsql security definer set search_path = public as $$
declare c public.customers; who uuid;
begin
  if new.customer_id is null or (tg_op = 'UPDATE' and old.customer_id is not distinct from new.customer_id) then
    return new;
  end if;
  select * into c from public.customers where id = new.customer_id and business_id = new.business_id for update;
  if c.id is null then return new; end if;

  if c.source_touch_at is null and c.lifecycle_stage in ('lead','prospect') then
    update public.customers set
      source_campaign_id = new.campaign_id, source_campaign = new.campaign_name, source_adset_id = new.adset_id,
      source_ad_id = new.ad_id, source_ad = new.ad_name, source_touch_at = new.occurred_at,
      -- An ad beats the organic chat source the inbox gave the lead a moment earlier.
      source = case when nullif(source, '') is null or source in ('whatsapp','facebook','instagram') then
        case when new.kind = 'ctwa' then 'whatsapp_ads' when new.platform = 'instagram' then 'instagram_ads' else 'facebook_ads' end
        else source end
     where id = c.id;
  end if;

  if new.kind = 'lead_form' and c.lifecycle_stage = 'lead' then
    who := coalesce(c.owner_user_id, public.os_pick_assignee(new.business_id, new.channel_id, c.id));
    if who is not null and c.owner_user_id is null then
      update public.customers set owner_user_id = who where id = c.id;
    end if;
    if not exists (select 1 from public.activities a where a.customer_id = c.id and a.kind = 'follow_up' and a.done_at is null) then
      insert into public.activities (business_id, customer_id, kind, title, body, due_at, assignee_user_id)
      values (new.business_id, c.id, 'follow_up', left('Call ' || c.name || ' — new ad lead', 200),
              nullif(concat_ws(' · ', 'Lead form', new.campaign_name, new.ad_name), 'Lead form'),
              now() + interval '15 minutes', who);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists lead_touches_linked on public.lead_touches;
create trigger lead_touches_linked after insert or update of customer_id on public.lead_touches
  for each row execute function public.os_lead_touch_linked();

-- A deal inherits its contact's source when none is given (crm_convert_lead already copies it).
create or replace function public.os_deal_source_default()
returns trigger language plpgsql security invoker set search_path = public as $$
begin
  if nullif(new.source, '') is null and new.customer_id is not null then
    select c.source into new.source from public.customers c where c.id = new.customer_id and c.business_id = new.business_id;
  end if;
  return new;
end $$;
drop trigger if exists deals_source_default on public.deals;
create trigger deals_source_default before insert on public.deals
  for each row execute function public.os_deal_source_default();

-- ── Ad spend (synced daily) ──────────────────────────────────────────────────
create table if not exists public.ad_campaigns (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  ad_account_id text not null,
  external_id text not null,
  name text,
  objective text,
  currency text,
  last_synced_at timestamptz not null default now(),
  unique (business_id, external_id)
);
create table if not exists public.ad_campaign_insights (
  campaign_id uuid not null references public.ad_campaigns(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  date date not null,
  spend numeric(14,2) not null default 0 check (spend >= 0),
  impressions bigint not null default 0,
  clicks bigint not null default 0,
  leads int not null default 0,
  conversations int not null default 0,
  primary key (campaign_id, date)
);
create index if not exists ad_campaign_insights_business_idx on public.ad_campaign_insights (business_id, date);
alter table public.ad_campaigns enable row level security;
alter table public.ad_campaign_insights enable row level security;
revoke all on public.ad_campaigns, public.ad_campaign_insights from anon, authenticated;
grant select on public.ad_campaigns, public.ad_campaign_insights to authenticated;
grant all on public.ad_campaigns, public.ad_campaign_insights to service_role;
drop policy if exists ad_campaigns_read on public.ad_campaigns;
create policy ad_campaigns_read on public.ad_campaigns for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']));
drop policy if exists ad_campaign_insights_read on public.ad_campaign_insights;
create policy ad_campaign_insights_read on public.ad_campaign_insights for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']));

-- ── The report ───────────────────────────────────────────────────────────────
create or replace function public.marketing_attribution(p_business_id uuid, p_from date, p_to date, p_group text default 'source')
returns jsonb language plpgsql stable security invoker set search_path = public as $$
declare v_cur text; v_start timestamptz; v_end timestamptz; r jsonb;
begin
  if not public.has_business_role(p_business_id, array['owner','admin','accountant','viewer']) then
    raise exception 'You do not have permission to view marketing reports.' using errcode = '42501';
  end if;
  if p_group not in ('source','campaign','ad') then
    raise exception 'Group by source, campaign or ad.' using errcode = 'P0001', hint = 'invalid_status';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'Pick a period of up to one year.' using errcode = 'P0001', hint = 'invalid_range';
  end if;
  select default_currency::text into v_cur from public.businesses where id = p_business_id;
  v_start := p_from::timestamp at time zone 'Africa/Cairo';
  v_end := (p_to + 1)::timestamp at time zone 'Africa/Cairo';

  with cohort as (
    select c.id, c.lead_status, c.converted_at, c.source_touch_at,
           case p_group when 'source' then coalesce(nullif(c.source, ''), 'unknown')
                        when 'campaign' then c.source_campaign_id
                        else c.source_ad_id end as k,
           case p_group when 'source' then coalesce(nullif(c.source, ''), 'unknown')
                        when 'campaign' then c.source_campaign
                        else c.source_ad end as label
      from public.customers c
     where c.business_id = p_business_id and c.created_at >= v_start and c.created_at < v_end
       and (nullif(c.source, '') is not null or c.lead_status is not null)
  ), d as (
    select x.k, count(dl.id) deals, count(dl.id) filter (where dl.stage = 'won') won,
           coalesce(sum(dl.value) filter (where dl.stage = 'won' and dl.currency_code = v_cur), 0) won_value
      from cohort x join public.deals dl on dl.customer_id = x.id and dl.business_id = p_business_id
     group by x.k
  ), inv as (
    select x.k, coalesce(sum(i.total), 0) revenue
      from cohort x join public.invoices i on i.customer_id = x.id and i.business_id = p_business_id
     where i.status::text not in ('draft','void','cancelled') and i.currency::text = v_cur
       and (x.source_touch_at is null or i.issue_date >= (x.source_touch_at at time zone 'Africa/Cairo')::date)
     group by x.k
  ), l as (
    select k, max(label) label, count(*) leads,
           count(*) filter (where lead_status = 'qualified' or converted_at is not null) qualified,
           count(*) filter (where converted_at is not null) converted
      from cohort group by k
  ), s as (
    select ac.external_id k, max(ac.name) label, sum(ai.spend) spend, sum(ai.clicks) clicks, sum(ai.leads) meta_leads
      from public.ad_campaigns ac join public.ad_campaign_insights ai on ai.campaign_id = ac.id
     where p_group = 'campaign' and ac.business_id = p_business_id and ac.currency = v_cur
       and ai.date between p_from and p_to
     group by ac.external_id
  ), res as (
    select coalesce(l.k, s.k) k, coalesce(l.label, s.label) label,
           coalesce(l.leads, 0) leads, coalesce(l.qualified, 0) qualified, coalesce(l.converted, 0) converted,
           coalesce(d.deals, 0) deals, coalesce(d.won, 0) won, coalesce(d.won_value, 0) won_value,
           coalesce(inv.revenue, 0) revenue, s.spend, s.clicks, s.meta_leads
      from l full join s on s.k = l.k
      left join d on d.k is not distinct from coalesce(l.k, s.k)
      left join inv on inv.k is not distinct from coalesce(l.k, s.k)
  )
  select jsonb_build_object(
    'from', p_from, 'to', p_to, 'group', p_group, 'currency', v_cur,
    'rows', coalesce(jsonb_agg(jsonb_build_object(
        'key', k, 'name', label, 'leads', leads, 'qualified', qualified, 'converted', converted,
        'deals', deals, 'won', won, 'wonValue', won_value, 'revenue', revenue,
        'winRate', case when deals = 0 then null else round(100.0 * won / deals, 1) end,
        'spend', spend, 'clicks', clicks, 'metaLeads', meta_leads,
        'costPerLead', case when spend is null or leads = 0 then null else round(spend / leads, 2) end,
        'roas', case when spend is null or spend = 0 then null else round(revenue / spend, 2) end)
      order by leads desc, revenue desc, k), '[]'::jsonb),
    'totals', jsonb_build_object(
        'leads', coalesce(sum(leads), 0), 'qualified', coalesce(sum(qualified), 0), 'converted', coalesce(sum(converted), 0),
        'deals', coalesce(sum(deals), 0), 'won', coalesce(sum(won), 0), 'wonValue', coalesce(sum(won_value), 0),
        'revenue', coalesce(sum(revenue), 0), 'spend', sum(spend),
        'roas', case when coalesce(sum(spend), 0) = 0 then null else round(sum(revenue) / sum(spend), 2) end))
    into r from res;
  return r;
end $$;
revoke all on function public.marketing_attribution(uuid, date, date, text) from public, anon;
grant execute on function public.marketing_attribution(uuid, date, date, text) to authenticated, service_role;
