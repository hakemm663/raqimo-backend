-- Phase B4 — CRM gaps: explainable lead score, deal → project, stale-deal and overdue-follow-up alerts.
--
--   customers.lead_score / lead_score_band / lead_score_reasons   rule-based, 0–100, set only by Raqimo.
--       Source (≤25) + recency (≤20) + engagement (≤35) + value (≤20). Unqualified = 0.
--       Re-scored when the lead, its activities, deals or chat change, and daily (recency decays).
--   deals.last_activity_at   stage/value/date/owner change or any activity on the deal. Stale = open and
--       nothing for 14 days. deals.stale_alerted_at makes each stale spell alert once.
--   activities.overdue_alerted_at   follow-ups overdue 2+ days escalate to owner/admins once.
--   crm_daily_sweep()   service role, from /jobs/run-daily.
--   crm_deal_to_project()   one transaction: project + lead member + a note on the deal; idempotent.

-- ── Lead score ───────────────────────────────────────────────────────────────
alter table public.customers add column if not exists lead_score int check (lead_score between 0 and 100);
alter table public.customers add column if not exists lead_score_band text check (lead_score_band in ('hot','warm','cold'));
alter table public.customers add column if not exists lead_score_reasons jsonb not null default '[]'::jsonb;
alter table public.customers add column if not exists lead_scored_at timestamptz;
create index if not exists customers_lead_score_idx on public.customers (business_id, lead_score desc nulls last)
  where lifecycle_stage in ('lead','prospect');

-- Attribution (B3) and score are set by Raqimo only.
create or replace function public.os_customer_attribution_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and pg_trigger_depth() <= 1 then
    if tg_op = 'INSERT' then
      if new.source_campaign_id is not null or new.source_campaign is not null or new.source_adset_id is not null
         or new.source_ad_id is not null or new.source_ad is not null or new.source_touch_at is not null then
        raise exception 'Ad attribution is set by Raqimo from Meta.' using errcode = 'P0001', hint = 'attribution_locked';
      end if;
      if new.lead_score is not null or new.lead_score_band is not null or new.lead_score_reasons <> '[]'::jsonb or new.lead_scored_at is not null then
        raise exception 'The lead score is calculated by Raqimo.' using errcode = 'P0001', hint = 'score_locked';
      end if;
    else
      if (new.source_campaign_id, new.source_campaign, new.source_adset_id, new.source_ad_id, new.source_ad, new.source_touch_at)
         is distinct from (old.source_campaign_id, old.source_campaign, old.source_adset_id, old.source_ad_id, old.source_ad, old.source_touch_at) then
        raise exception 'Ad attribution is set by Raqimo from Meta.' using errcode = 'P0001', hint = 'attribution_locked';
      end if;
      if (new.lead_score, new.lead_score_band, new.lead_score_reasons, new.lead_scored_at)
         is distinct from (old.lead_score, old.lead_score_band, old.lead_score_reasons, old.lead_scored_at) then
        raise exception 'The lead score is calculated by Raqimo.' using errcode = 'P0001', hint = 'score_locked';
      end if;
    end if;
  end if;
  return new;
end $$;

-- The rules. One reason per factor that scored (or explains a zero), so the UI can show "why".
create or replace function public.crm_lead_score_compute(p_customer uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  c public.customers;
  reasons jsonb := '[]'::jsonb;
  pts int; total int := 0; eng int := 0;
  v_last timestamptz; v_inbound timestamptz; v_done int; v_meeting boolean; v_open_deal numeric; v_has_open boolean; v_avg numeric; v_value numeric;
begin
  select * into c from public.customers where id = p_customer;
  if c.id is null then return null; end if;
  if c.lead_status = 'unqualified' then
    return jsonb_build_object('score', 0, 'band', 'cold', 'reasons', jsonb_build_array(jsonb_build_object(
      'factor', 'status', 'points', 0, 'en', 'Marked unqualified', 'ar', 'غير مؤهل')));
  end if;

  -- Source (≤25)
  pts := case
    when c.source = 'referral' then 25
    when c.source in ('facebook_ads','instagram_ads','whatsapp_ads') then 20
    when c.source in ('website','web_form') then 18
    when c.source in ('whatsapp','facebook','instagram') then 15
    when nullif(c.source, '') is null then 0
    else 10 end;
  reasons := reasons || jsonb_build_object('factor', 'source', 'points', pts,
    'en', case when c.source = 'referral' then 'Referred to you'
               when c.source in ('facebook_ads','instagram_ads','whatsapp_ads') then 'Came from your ad'
               when c.source in ('website','web_form') then 'Filled your website form'
               when c.source in ('whatsapp','facebook','instagram') then 'Messaged you first'
               when nullif(c.source, '') is null then 'Source unknown'
               else 'Added by your team' end,
    'ar', case when c.source = 'referral' then 'جاء بترشيح'
               when c.source in ('facebook_ads','instagram_ads','whatsapp_ads') then 'جاء من إعلانك'
               when c.source in ('website','web_form') then 'ملأ نموذج موقعك'
               when c.source in ('whatsapp','facebook','instagram') then 'راسلك أولًا'
               when nullif(c.source, '') is null then 'المصدر غير معروف'
               else 'أضافه فريقك' end);
  total := total + pts;

  -- Engagement facts
  select max(sc.last_inbound_at) into v_inbound from public.social_conversations sc where sc.customer_id = c.id;
  select count(*) filter (where a.kind <> 'note'), coalesce(bool_or(a.kind = 'meeting'), false), max(a.done_at)
    into v_done, v_meeting, v_last
    from public.activities a where a.customer_id = c.id and a.done_at is not null;

  -- Recency (≤20): the latest of created, contacted, a done activity, an inbound chat message.
  v_last := greatest(c.created_at, c.last_contacted_at, v_last, v_inbound);
  pts := case when v_last >= now() - interval '1 day' then 20 when v_last >= now() - interval '7 days' then 14
              when v_last >= now() - interval '30 days' then 6 else 0 end;
  reasons := reasons || jsonb_build_object('factor', 'recency', 'points', pts,
    'en', case pts when 20 then 'Active in the last day' when 14 then 'Active this week' when 6 then 'Active this month' else 'Quiet for over a month' end,
    'ar', case pts when 20 then 'نشط خلال آخر يوم' when 14 then 'نشط هذا الأسبوع' when 6 then 'نشط هذا الشهر' else 'لا نشاط منذ أكثر من شهر' end);
  total := total + pts;

  -- Engagement (≤35)
  if v_inbound >= now() - interval '14 days' then
    eng := eng + 15;
    reasons := reasons || jsonb_build_object('factor', 'engagement', 'points', 15, 'en', 'Replied on chat in the last 2 weeks', 'ar', 'ردّ في المحادثة خلال أسبوعين');
  end if;
  if v_done > 0 then
    pts := case when v_done >= 3 then 12 else 6 end;
    eng := eng + pts;
    reasons := reasons || jsonb_build_object('factor', 'engagement', 'points', pts,
      'en', v_done || ' call(s)/message(s) logged', 'ar', 'تم تسجيل ' || v_done || ' تواصل');
  end if;
  if v_meeting then
    eng := eng + 8;
    reasons := reasons || jsonb_build_object('factor', 'engagement', 'points', 8, 'en', 'Had a meeting', 'ar', 'تم عقد اجتماع');
  end if;
  if c.lead_status = 'qualified' then
    eng := eng + 10;
    reasons := reasons || jsonb_build_object('factor', 'engagement', 'points', 10, 'en', 'Qualified by your team', 'ar', 'أهّله فريقك');
  end if;
  if eng = 0 then
    reasons := reasons || jsonb_build_object('factor', 'engagement', 'points', 0, 'en', 'No conversation yet', 'ar', 'لا تواصل بعد');
  end if;
  total := total + least(eng, 35);

  -- Value (≤20): open deal, and the bigger of the estimate / open deal against the average won deal (last year).
  select max(d.value), count(*) > 0 into v_open_deal, v_has_open
    from public.deals d where d.customer_id = c.id and d.stage not in ('won','lost');
  select avg(d.value) into v_avg from public.deals d
   where d.business_id = c.business_id and d.stage = 'won' and d.won_at >= now() - interval '365 days' and d.value > 0;
  v_value := greatest(coalesce(c.estimated_value, 0), coalesce(v_open_deal, 0));
  pts := 0;
  if v_has_open then
    pts := pts + 8;
    reasons := reasons || jsonb_build_object('factor', 'value', 'points', 8, 'en', 'Has an open deal', 'ar', 'لديه صفقة مفتوحة');
  end if;
  if v_avg is not null and v_value >= v_avg then
    pts := pts + 12;
    reasons := reasons || jsonb_build_object('factor', 'value', 'points', 12, 'en', 'Worth at least your average sale', 'ar', 'قيمته تعادل متوسط مبيعاتك أو أكثر');
  elsif v_value > 0 then
    pts := pts + 6;
    reasons := reasons || jsonb_build_object('factor', 'value', 'points', 6, 'en', 'Has an estimated value', 'ar', 'له قيمة متوقعة');
  end if;
  if pts = 0 then
    reasons := reasons || jsonb_build_object('factor', 'value', 'points', 0, 'en', 'No value or deal yet', 'ar', 'لا قيمة أو صفقة بعد');
  end if;
  total := least(100, total + pts);

  return jsonb_build_object('score', total,
    'band', case when total >= 70 then 'hot' when total >= 40 then 'warm' else 'cold' end, 'reasons', reasons);
end $$;
revoke all on function public.crm_lead_score_compute(uuid) from public, anon, authenticated;

create or replace function public.crm_score_lead(p_customer uuid)
returns void language plpgsql security definer set search_path = public as $$
declare c public.customers; s jsonb;
begin
  select * into c from public.customers where id = p_customer;
  if c.id is null then return; end if;
  if c.lifecycle_stage not in ('lead','prospect') then
    if c.lead_score is not null then
      update public.customers set lead_score = null, lead_score_band = null, lead_score_reasons = '[]'::jsonb, lead_scored_at = now()
       where id = c.id;
    end if;
    return;
  end if;
  s := public.crm_lead_score_compute(c.id);
  update public.customers set lead_score = (s->>'score')::int, lead_score_band = s->>'band',
         lead_score_reasons = s->'reasons', lead_scored_at = now()
   where id = c.id;
end $$;
revoke all on function public.crm_score_lead(uuid) from public, anon, authenticated;
grant execute on function public.crm_score_lead(uuid) to service_role;

create or replace function public.os_rescore_customer()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'customers' then
    perform public.crm_score_lead(new.id);
  elsif tg_op = 'DELETE' then
    if old.customer_id is not null then perform public.crm_score_lead(old.customer_id); end if;
    return old;
  elsif new.customer_id is not null then
    perform public.crm_score_lead(new.customer_id);
  end if;
  return new;
end $$;
drop trigger if exists customers_rescore on public.customers;
create trigger customers_rescore after insert or update of lead_status, lifecycle_stage, source, estimated_value, last_contacted_at
  on public.customers for each row execute function public.os_rescore_customer();
drop trigger if exists deals_rescore on public.deals;
create trigger deals_rescore after insert or update of value, stage, customer_id or delete on public.deals
  for each row execute function public.os_rescore_customer();
drop trigger if exists activities_rescore on public.activities;
create trigger activities_rescore after insert or update of done_at, kind or delete on public.activities
  for each row execute function public.os_rescore_customer();
drop trigger if exists social_conversations_rescore on public.social_conversations;
create trigger social_conversations_rescore after update of last_inbound_at, customer_id on public.social_conversations
  for each row execute function public.os_rescore_customer();

-- ── Deal activity + stale alerts ─────────────────────────────────────────────
alter table public.deals add column if not exists last_activity_at timestamptz not null default now();
alter table public.deals add column if not exists stale_alerted_at timestamptz;
update public.deals d set last_activity_at = greatest(d.updated_at, d.created_at,
  coalesce((select max(a.created_at) from public.activities a where a.deal_id = d.id), d.created_at));
create index if not exists deals_open_activity_idx on public.deals (last_activity_at) where stage not in ('won','lost');

create or replace function public.os_deal_activity_stamp()
returns trigger language plpgsql set search_path = public as $$
declare by_user boolean := auth.uid() is not null and pg_trigger_depth() <= 1;
begin
  if tg_op = 'INSERT' then
    new.last_activity_at := now(); new.stale_alerted_at := null;
    return new;
  end if;
  if (new.stage, new.value, new.expected_close, new.owner_user_id, new.title, new.customer_id)
     is distinct from (old.stage, old.value, old.expected_close, old.owner_user_id, old.title, old.customer_id) then
    new.last_activity_at := now();
  elsif by_user then
    new.last_activity_at := old.last_activity_at;
  end if;
  if by_user then new.stale_alerted_at := old.stale_alerted_at; end if;
  return new;
end $$;
drop trigger if exists deals_activity_stamp on public.deals;
create trigger deals_activity_stamp before insert or update on public.deals
  for each row execute function public.os_deal_activity_stamp();

create or replace function public.os_activity_touch_deal()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.deal_id is not null then
    update public.deals set last_activity_at = now() where id = new.deal_id and business_id = new.business_id;
  end if;
  return new;
end $$;
drop trigger if exists activities_touch_deal on public.activities;
create trigger activities_touch_deal after insert or update of done_at on public.activities
  for each row execute function public.os_activity_touch_deal();

-- ── Follow-up escalation marker ──────────────────────────────────────────────
alter table public.activities add column if not exists overdue_alerted_at timestamptz;
create or replace function public.os_activity_overdue_marker()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then new.overdue_alerted_at := null; return new; end if;
  if new.due_at is distinct from old.due_at then new.overdue_alerted_at := null;
  elsif auth.uid() is not null and pg_trigger_depth() <= 1 then new.overdue_alerted_at := old.overdue_alerted_at; end if;
  return new;
end $$;
drop trigger if exists activities_overdue_marker on public.activities;
create trigger activities_overdue_marker before insert or update on public.activities
  for each row execute function public.os_activity_overdue_marker();
create index if not exists activities_overdue_idx on public.activities (due_at) where done_at is null and overdue_alerted_at is null;

-- ── Notification types ───────────────────────────────────────────────────────
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('invoice_viewed', 'payment_received', 'overdue_alert', 'installment_due', 'subscription_activated',
                  'account_health', 'invoice_created', 'overdue_digest', 'general',
                  'order_new', 'order_cancelled', 'delivery_assigned', 'delivery_delivered', 'delivery_failed',
                  'deliveries_stuck', 'task_assigned', 'task_done', 'tasks_due', 'deal_won', 'followup_assigned',
                  'followups_due', 'leave_requested', 'leave_approved', 'leave_rejected', 'leave_pending', 'stock_low',
                  'team_joined', 'task_mention', 'task_comment', 'conversation_assigned', 'inbox_sla_breached',
                  'channel_error', 'channel_token_expiring', 'deals_stale', 'followups_overdue'));

create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low',
                                  'task_mention','task_comment','conversation_assigned','inbox_sla_breached',
                                  'channel_error','channel_token_expiring','deals_stale','followups_overdue')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

-- ── Daily CRM sweep (service role) ───────────────────────────────────────────
create or replace function public.crm_daily_sweep()
returns jsonb language plpgsql security definer set search_path = public as $$
declare r record; ids uuid[]; n_stale int := 0; n_overdue int := 0; n_scored int := 0;
begin
  -- 1. Deals with nothing for 14 days: one alert per spell, to the deal owner (or owner/admins).
  select coalesce(array_agg(id), '{}') into ids from public.deals
   where stage not in ('won','lost') and last_activity_at < now() - interval '14 days'
     and (stale_alerted_at is null or stale_alerted_at < last_activity_at);
  for r in select d.business_id, d.owner_user_id uid, count(*) c,
                  (d.owner_user_id is not null and exists (select 1 from public.business_members m
                     where m.business_id = d.business_id and m.user_id = d.owner_user_id)) has_owner
             from public.deals d where d.id = any(ids) group by 1, 2 loop
    if r.has_owner then
      perform public.os_notify(r.uid, r.business_id, 'deals_stale', r.c || ' deal(s) going cold', r.c || ' صفقة تبرد',
        'No calls, notes or stage changes for 14 days. Follow up before you lose them.',
        'لا مكالمات أو ملاحظات أو تغيير مرحلة منذ ١٤ يومًا. تابع قبل أن تخسرها.',
        jsonb_build_object('route', 'deals', 'action', 'open_stale_deals'));
    else
      perform public.os_notify_managers(r.business_id, 'deals_stale', r.c || ' deal(s) going cold', r.c || ' صفقة تبرد',
        'No calls, notes or stage changes for 14 days, and no one owns them.',
        'لا نشاط منذ ١٤ يومًا ولا يوجد مسؤول عنها.',
        jsonb_build_object('route', 'deals', 'action', 'open_stale_deals'));
    end if;
    n_stale := n_stale + r.c;
  end loop;
  update public.deals set stale_alerted_at = now() where id = any(ids);

  -- 2. Follow-ups overdue 2+ days: escalate once to owner/admins (assignees already get the daily digest).
  select coalesce(array_agg(id), '{}') into ids from public.activities
   where done_at is null and due_at < now() - interval '2 days' and overdue_alerted_at is null;
  for r in select business_id, count(*) c, count(*) filter (where assignee_user_id is null) unassigned
             from public.activities where id = any(ids) group by 1 loop
    perform public.os_notify_managers(r.business_id, 'followups_overdue',
      r.c || ' follow-up(s) overdue 2+ days', r.c || ' متابعة متأخرة أكثر من يومين',
      case when r.unassigned > 0 then r.unassigned || ' have no one assigned. Customers are waiting.' else 'Customers are waiting. Check with your team.' end,
      case when r.unassigned > 0 then r.unassigned || ' بدون مسؤول. العملاء ينتظرون.' else 'العملاء ينتظرون. راجع فريقك.' end,
      jsonb_build_object('route', 'followups', 'action', 'open_overdue_followups'));
    n_overdue := n_overdue + r.c;
  end loop;
  update public.activities set overdue_alerted_at = now() where id = any(ids);

  -- 3. Recency decays: re-score open leads not scored in the last 20 hours.
  for r in select id from public.customers
            where lifecycle_stage in ('lead','prospect') and (lead_scored_at is null or lead_scored_at < now() - interval '20 hours') loop
    perform public.crm_score_lead(r.id);
    n_scored := n_scored + 1;
  end loop;
  return jsonb_build_object('staleDeals', n_stale, 'overdueFollowups', n_overdue, 'leadsScored', n_scored);
end $$;
revoke all on function public.crm_daily_sweep() from public, anon, authenticated;
grant execute on function public.crm_daily_sweep() to service_role;

-- ── Deal → project ───────────────────────────────────────────────────────────
create or replace function public.crm_deal_to_project(p_business_id uuid, p_deal_id uuid, p_name text default null,
  p_board_template text default 'client', p_start date default null, p_due date default null)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare d public.deals; v_company uuid; v_id uuid; v_lead uuid; v_start date; v_due date; v_name text;
begin
  if not public.has_business_role(p_business_id, array['owner','admin']) then
    raise exception 'Only owners and admins can start projects.' using errcode = '42501';
  end if;
  select * into d from public.deals where id = p_deal_id and business_id = p_business_id for update;
  if d.id is null then
    raise exception 'Deal not found.' using errcode = 'P0001', hint = 'not_found';
  end if;
  if d.stage = 'lost' then
    raise exception 'This deal was lost. Reopen it before starting a project.' using errcode = 'P0001', hint = 'deal_lost';
  end if;
  select id into v_id from public.projects where business_id = p_business_id and deal_id = d.id order by created_at limit 1;
  if v_id is not null then
    return jsonb_build_object('projectId', v_id, 'created', false);
  end if;
  v_start := coalesce(p_start, public.business_today());
  v_due := coalesce(p_due, case when d.expected_close >= v_start then d.expected_close end);
  if v_due is not null and v_due < v_start then
    raise exception 'The due date is before the start date.' using errcode = 'P0001', hint = 'invalid_range';
  end if;
  v_name := coalesce(nullif(trim(p_name), ''), d.title);
  select company_id into v_company from public.customers where id = d.customer_id and business_id = p_business_id;
  v_lead := coalesce(d.owner_user_id, auth.uid());
  insert into public.projects (business_id, customer_id, company_id, deal_id, name, description, owner_user_id, status,
                               board_template, start_date, due_date, budget)
  values (p_business_id, d.customer_id, v_company, d.id, left(v_name, 200), 'Started from the deal “' || d.title || '”.',
          v_lead, 'active', coalesce(p_board_template, 'client'), v_start, v_due, case when d.value > 0 then d.value end)
  returning id into v_id;
  if v_lead is not null and exists (select 1 from public.business_members where business_id = p_business_id and user_id = v_lead) then
    insert into public.project_members (business_id, project_id, user_id, role) values (p_business_id, v_id, v_lead, 'lead')
    on conflict do nothing;
  end if;
  insert into public.activities (business_id, customer_id, deal_id, kind, title, done_at)
  values (p_business_id, d.customer_id, d.id, 'note', left('Project started: ' || v_name, 200), now());
  return jsonb_build_object('projectId', v_id, 'created', true);
end $$;
revoke all on function public.crm_deal_to_project(uuid, uuid, text, text, date, date) from public, anon;
grant execute on function public.crm_deal_to_project(uuid, uuid, text, text, date, date) to authenticated, service_role;

-- Score every open lead now.
do $$ declare r record; begin
  for r in select id from public.customers where lifecycle_stage in ('lead','prospect') loop
    perform public.crm_score_lead(r.id);
  end loop;
end $$;
