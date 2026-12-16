-- AI Insights: stored, deduplicated per (business_id, kind).
-- Written only via service-role (store-on-fetch from InsightsService, or later daily job).
-- Users can read (RLS: is_business_member); no direct user inserts.

create table if not exists public.ai_insights (
  id               uuid          primary key default gen_random_uuid(),
  business_id      uuid          not null references public.businesses(id) on delete cascade,
  kind             text          not null,
  severity         text          not null check (severity  in ('high','medium','low')),
  tone             text          not null check (tone       in ('positive','info','warning','urgent')),
  title_en         text          not null,
  title_ar         text          not null,
  body_en          text          not null,
  body_ar          text          not null,
  action_type      text          not null default 'none',
  action_target_id text,
  metric_key       text,
  metric_value     numeric,
  metric_currency  text,
  generated_at     timestamptz   not null default now(),

  unique (business_id, kind)
);

create index if not exists ai_insights_biz_idx
  on public.ai_insights (business_id, generated_at desc);

alter table public.ai_insights enable row level security;

-- Members can read their own business insights.
create policy ai_insights_read
  on public.ai_insights for select
  using (public.is_business_member(business_id));

-- Writes are service-role only (InsightsService admin()).
-- No INSERT / UPDATE policy for authenticated users.
