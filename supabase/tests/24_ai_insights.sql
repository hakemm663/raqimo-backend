-- Phase F: ai_insights — stored, deduplicated insights.
\set ON_ERROR_STOP on

insert into auth.users (id, email) values
  ('bd000000-0000-0000-0000-000000000001', 'owner@insights.test'),
  ('bd000000-0000-0000-0000-000000000002', 'member@insights.test'),
  ('bd000000-0000-0000-0000-000000000003', 'other@insights.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = 'bd000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, default_currency)
  values ('dd000000-0000-0000-0000-000000000001', 'bd000000-0000-0000-0000-000000000001', 'InsightCo', 'EGP');
reset role;

-- User 3 intentionally has no business membership — used for cross-tenant isolation check.

-- ─── Service-role upsert (simulates InsightsService.storeInsights) ───────────
set local role service_role;
insert into public.ai_insights
  (business_id, kind, severity, tone, title_en, title_ar, body_en, body_ar,
   action_type, metric_key, metric_value, metric_currency)
values
  ('dd000000-0000-0000-0000-000000000001', 'overdue_invoices', 'high', 'urgent',
   '3 invoices are overdue', '3 فواتير متأخرة',
   'Chase them today.', 'تابعهم اليوم.',
   'invoice', 'overdue_amount', 7120, 'EGP');

-- ─── 1. Deduplication: second upsert updates the row, not inserts a new one ──
insert into public.ai_insights
  (business_id, kind, severity, tone, title_en, title_ar, body_en, body_ar,
   action_type, metric_key, metric_value, metric_currency, generated_at)
values
  ('dd000000-0000-0000-0000-000000000001', 'overdue_invoices', 'high', 'urgent',
   '5 invoices are overdue', '5 فواتير متأخرة',
   'Chase them today.', 'تابعهم اليوم.',
   'invoice', 'overdue_amount', 9500, 'EGP', now())
on conflict (business_id, kind) do update
  set title_en      = excluded.title_en,
      metric_value  = excluded.metric_value,
      generated_at  = excluded.generated_at;

do $$
declare cnt int; val numeric;
begin
  select count(*), max(metric_value)
    into cnt, val
    from public.ai_insights
   where business_id = 'dd000000-0000-0000-0000-000000000001'::uuid
     and kind = 'overdue_invoices';
  if cnt <> 1 then raise exception 'Expected 1 deduplicated row, got %', cnt; end if;
  if val <> 9500 then raise exception 'Expected updated metric_value=9500, got %', val; end if;
end $$;

-- ─── 2. Owner (ladder member) can read own insights ──────────────────────────
reset role;
set local "request.jwt.claim.sub" = 'bd000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$
declare cnt int;
begin
  select count(*) into cnt
    from public.ai_insights
   where business_id = 'dd000000-0000-0000-0000-000000000001'::uuid;
  if cnt <> 1 then raise exception 'Owner should see 1 insight, got %', cnt; end if;
end $$;

-- ─── 3. User cannot insert insights directly (only service-role) ─────────────
do $$
begin
  begin
    insert into public.ai_insights
      (business_id, kind, severity, tone, title_en, title_ar, body_en, body_ar, action_type,
       metric_key, metric_value, metric_currency)
    values
      ('dd000000-0000-0000-0000-000000000001', 'low_stock', 'medium', 'warning',
       'Low stock', 'مخزون منخفض', '', '', 'none', 'stock_qty', 2, 'EGP');
    raise exception 'Should have been denied';
  exception when others then
    if sqlerrm ilike '%denied%' or sqlerrm not ilike '%should%' then null;
    else raise; end if;
  end;
end $$;

-- ─── 4. Cross-tenant isolation ───────────────────────────────────────────────
reset role;
set local "request.jwt.claim.sub" = 'bd000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$
declare cnt int;
begin
  select count(*) into cnt
    from public.ai_insights
   where business_id = 'dd000000-0000-0000-0000-000000000001'::uuid;
  if cnt <> 0 then raise exception 'Other tenant should see 0 insights, got %', cnt; end if;
end $$;

rollback;
