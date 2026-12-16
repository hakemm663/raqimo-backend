-- Notifications that a solo owner actually receives.
--
-- os_notify() skips the user who caused the change. That is right for echoes
-- ("New order ORD-1" to the person who just typed it) but wrong for alerts
-- about the state of the business: an owner who sells the last units must
-- still hear "stock is low", and one who logs a large expense must still hear
-- "budget exceeded". os_alert() is os_notify() without the actor skip.
--
-- Also: proposals get accepted / rejected / expired notifications, and a
-- daily sweep expires lapsed proposals and warns before they lapse.

-- New notification types. The check must list them, or an insert fails —
-- inside a trigger that would roll back the proposal update itself.
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type = any (array[
  'invoice_viewed','payment_received','overdue_alert','installment_due','subscription_activated','account_health','invoice_created','overdue_digest','general','order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed','deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned','followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low','team_joined','task_mention','task_comment','conversation_assigned','inbox_sla_breached','channel_error','channel_token_expiring','deals_stale','followups_overdue','invoice_recurring_created','invoice_recurring_failed','budget_warning','budget_exceeded','expense_unusual',
  'welcome','trial_day','trial_ended','proposal_accepted','proposal_rejected','proposal_expired','proposals_expiring'
]::text[]));

create or replace function public.os_alert(
  p_user uuid, p_business uuid, p_type text,
  p_title_en text, p_title_ar text, p_body_en text, p_body_ar text,
  p_data jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null then return; end if;
  if coalesce(current_setting('raqimo.silent', true), '') = 'on' then return; end if;
  if not exists (select 1 from public.business_members where business_id = p_business and user_id = p_user) then return; end if;
  insert into public.notifications (user_id, business_id, type, title_en, title_ar, body_en, body_ar, data)
  values (p_user, p_business, p_type, left(p_title_en, 120), left(p_title_ar, 120), left(p_body_en, 400), left(p_body_ar, 400),
          coalesce(p_data, '{}'::jsonb) || jsonb_build_object('type', p_type));
end $$;

create or replace function public.os_alert_managers(
  p_business uuid, p_type text,
  p_title_en text, p_title_ar text, p_body_en text, p_body_ar text,
  p_data jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare m record;
begin
  for m in select user_id from public.business_members where business_id = p_business and role::text in ('owner', 'admin') loop
    perform public.os_alert(m.user_id, p_business, p_type, p_title_en, p_title_ar, p_body_en, p_body_ar, p_data);
  end loop;
end $$;

revoke execute on function public.os_alert(uuid, uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;
revoke execute on function public.os_alert_managers(uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;

-- Low stock and expense/budget alerts: same bodies, now delivered to the actor too.
do $$
declare def text;
begin
  def := pg_get_functiondef('public.os_notify_low_stock()'::regprocedure);
  execute replace(def, 'public.os_notify_managers(', 'public.os_alert_managers(');
  def := pg_get_functiondef('public.os_expense_alerts()'::regprocedure);
  execute replace(def, 'public.os_notify_managers(', 'public.os_alert_managers(');
end $$;

-- Proposals: tell the owner/admins when one is accepted, rejected or expires.
create or replace function public.os_notify_proposals()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  d jsonb := jsonb_build_object('route', 'proposals', 'entity_id', new.id, 'action', 'open_proposal');
  label text := coalesce(nullif(new.proposal_number, ''), nullif(new.title, ''), 'Proposal');
begin
  if new.status is not distinct from old.status then return new; end if;
  if new.status = 'accepted' then
    perform public.os_notify_managers(new.business_id, 'proposal_accepted',
      label || ' accepted', 'تم قبول العرض ' || label,
      'Worth ' || new.total || ' ' || new.currency || '. Convert it to an invoice to get paid.',
      'بقيمة ' || new.total || ' ' || new.currency || '. حوّله إلى فاتورة لتحصيل المبلغ.',
      d || jsonb_build_object('action', 'convert_proposal'));
  elsif new.status = 'rejected' then
    perform public.os_notify_managers(new.business_id, 'proposal_rejected',
      label || ' declined', 'تم رفض العرض ' || label,
      'Ask the client what would change their mind, or send a revised proposal.',
      'اسأل العميل عن سبب الرفض أو أرسل عرضًا معدّلًا.', d);
  elsif new.status = 'expired' then
    -- Set by the daily sweep (no actor), so alert everyone who manages.
    perform public.os_alert_managers(new.business_id, 'proposal_expired',
      label || ' expired', 'انتهت صلاحية العرض ' || label,
      'The client never answered. Follow up or send a fresh proposal.',
      'لم يرد العميل. تابع معه أو أرسل عرضًا جديدًا.', d);
  end if;
  return new;
end $$;

drop trigger if exists proposals_notify on public.proposals;
create trigger proposals_notify after update of status on public.proposals
  for each row execute function public.os_notify_proposals();

-- Daily: expire lapsed proposals; warn two days before and on the last day.
create or replace function public.proposals_daily_sweep()
returns jsonb language plpgsql security definer set search_path = public as $$
declare today date := public.business_today(); n_expired int := 0; n_soon int := 0; r record;
begin
  update public.proposals set status = 'expired'
   where status = 'sent' and valid_until is not null and valid_until < today;
  get diagnostics n_expired = row_count;

  for r in select business_id, count(*) c, min(valid_until) first_day
             from public.proposals
            where status = 'sent' and valid_until in (today, today + 2)
            group by 1 loop
    perform public.os_alert_managers(r.business_id, 'proposals_expiring',
      r.c || ' proposal(s) expire ' || case when r.first_day = today then 'today' else 'in 2 days' end,
      r.c || ' عرض تنتهي صلاحيته ' || case when r.first_day = today then 'اليوم' else 'خلال يومين' end,
      'Follow up with the client before the offer lapses.',
      'تابع مع العميل قبل انتهاء العرض.',
      jsonb_build_object('route', 'proposals', 'action', 'open_proposals'));
    n_soon := n_soon + 1;
  end loop;

  return jsonb_build_object('expired', n_expired, 'expiring_soon', n_soon);
end $$;

revoke execute on function public.proposals_daily_sweep() from public, anon, authenticated;
