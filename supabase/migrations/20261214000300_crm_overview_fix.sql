-- Fix: crm_overview 'sources' used a correlated subquery on an ungrouped column
-- (Postgres 42803 on production). Aggregate leads and won deals per source first, then join.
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
    'sources', coalesce((select jsonb_agg(jsonb_build_object('source', s.src, 'leads', s.leads, 'converted', s.conv,
                                                    'wonValue', coalesce(w.v, 0)) order by s.leads desc)
        from (select coalesce(nullif(source, ''), 'unknown') src, count(*) leads,
                     count(*) filter (where converted_at is not null) conv
                from public.customers where business_id = p_business_id and lead_status is not null
               group by 1) s
        left join (select coalesce(nullif(source, ''), 'unknown') src, sum(value) v
                     from public.deals where business_id = p_business_id and stage = 'won' group by 1) w
          on w.src = s.src), '[]'::jsonb),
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
