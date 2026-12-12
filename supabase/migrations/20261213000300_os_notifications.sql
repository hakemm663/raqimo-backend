-- Raqimo v2 — 24/7 notifications for the Business OS.
-- The database writes the in-app notification the moment something happens,
-- whatever path the change took (API, mobile, AI, direct PostgREST). The API
-- pushes it to devices right away (and a scheduled sweep pushes anything
-- missed), using pushed_at as the delivery marker. Every row carries an action
-- (route + entity) so the app opens the right screen.

alter table public.notifications add column if not exists pushed_at timestamptz;
-- Rows that existed before this migration were already delivered by the API.
update public.notifications set pushed_at = coalesce(pushed_at, created_at) where pushed_at is null;
-- Allow the Business OS notification types (and 'general', the API default).
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('invoice_viewed', 'payment_received', 'overdue_alert', 'installment_due', 'subscription_activated',
                  'account_health', 'invoice_created', 'overdue_digest', 'general',
                  'order_new', 'order_cancelled', 'delivery_assigned', 'delivery_delivered', 'delivery_failed',
                  'deliveries_stuck', 'task_assigned', 'task_done', 'tasks_due', 'deal_won', 'followup_assigned',
                  'followups_due', 'leave_requested', 'leave_approved', 'leave_rejected', 'leave_pending', 'stock_low',
                  'team_joined'));
create index if not exists notifications_unpushed_idx on public.notifications (created_at) where pushed_at is null;

-- One notification for one person. Never notifies people about their own action.
create or replace function public.os_notify(p_user uuid, p_business uuid, p_type text,
  p_title_en text, p_title_ar text, p_body_en text, p_body_ar text, p_data jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_user = auth.uid() then return; end if;
  if not exists (select 1 from public.business_members where business_id = p_business and user_id = p_user) then return; end if;
  insert into public.notifications (user_id, business_id, type, title_en, title_ar, body_en, body_ar, data)
  values (p_user, p_business, p_type, left(p_title_en, 120), left(p_title_ar, 120), left(p_body_en, 400), left(p_body_ar, 400),
          coalesce(p_data, '{}'::jsonb) || jsonb_build_object('type', p_type));
end $$;

-- Owner + admins (the people who run the business).
create or replace function public.os_notify_managers(p_business uuid, p_type text,
  p_title_en text, p_title_ar text, p_body_en text, p_body_ar text, p_data jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
declare m record;
begin
  for m in select user_id from public.business_members where business_id = p_business and role::text in ('owner','admin') loop
    perform public.os_notify(m.user_id, p_business, p_type, p_title_en, p_title_ar, p_body_en, p_body_ar, p_data);
  end loop;
end $$;
revoke all on function public.os_notify(uuid, uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.os_notify_managers(uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;

-- ── Orders: a new live order, or a cancellation ─────────────────────────────
create or replace function public.os_notify_orders()
returns trigger language plpgsql security definer set search_path = public as $$
declare live_old boolean := tg_op = 'UPDATE' and old.status not in ('draft','cancelled');
        live_new boolean := new.status not in ('draft','cancelled');
        d jsonb := jsonb_build_object('route', 'orders', 'entity_id', new.id, 'action', 'open_order');
begin
  if live_new and not live_old and (tg_op = 'INSERT' or old.status = 'draft') then
    perform public.os_notify_managers(new.business_id, 'order_new',
      'New order ' || coalesce(new.order_number, ''), 'طلب جديد ' || coalesce(new.order_number, ''),
      'A ' || new.channel || ' order for ' || new.total || ' ' || new.currency_code || ' is waiting to be fulfilled.',
      'طلب بقيمة ' || new.total || ' ' || new.currency_code || ' في انتظار التجهيز.', d);
  elsif tg_op = 'UPDATE' and new.status = 'cancelled' and old.status <> 'cancelled' then
    perform public.os_notify_managers(new.business_id, 'order_cancelled',
      'Order ' || coalesce(new.order_number, '') || ' cancelled', 'تم إلغاء الطلب ' || coalesce(new.order_number, ''),
      'Its items went back into stock.', 'رجعت أصنافه إلى المخزون.', d);
  end if;
  return new;
end $$;
drop trigger if exists orders_notify on public.orders;
create trigger orders_notify after insert or update of status on public.orders
  for each row execute function public.os_notify_orders();

-- ── Deliveries: assigned to a courier; delivered; failed ─────────────────────
create or replace function public.os_notify_deliveries()
returns trigger language plpgsql security definer set search_path = public as $$
declare d jsonb := jsonb_build_object('route', 'deliveries', 'entity_id', new.id, 'action', 'open_delivery');
        place text := coalesce(nullif(new.address, ''), nullif(new.city, ''), 'the customer');
        who text := coalesce(nullif(new.recipient_name, ''), 'the customer');
begin
  if new.courier_user_id is not null and (tg_op = 'INSERT' or new.courier_user_id is distinct from old.courier_user_id) then
    perform public.os_notify(new.courier_user_id, new.business_id, 'delivery_assigned',
      'New delivery for you', 'توصيلة جديدة لك',
      'Deliver to ' || who || ' — ' || place || '.', 'توصيل إلى ' || who || ' — ' || place || '.', d);
  end if;
  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    if new.status = 'delivered' then
      perform public.os_notify_managers(new.business_id, 'delivery_delivered',
        'Delivered to ' || who, 'تم التوصيل إلى ' || who,
        coalesce('Proof: ' || nullif(new.proof_note, ''), 'The courier marked it delivered.'),
        coalesce('الإثبات: ' || nullif(new.proof_note, ''), 'أكد المندوب التسليم.'), d);
    elsif new.status = 'failed' then
      perform public.os_notify_managers(new.business_id, 'delivery_failed',
        'Delivery failed — ' || who, 'تعذّر التوصيل — ' || who,
        coalesce(nullif(new.failure_reason, ''), 'No reason given.') || ' Reschedule or contact the customer.',
        coalesce(nullif(new.failure_reason, ''), 'بدون سبب.') || ' أعد الجدولة أو تواصل مع العميل.',
        d || jsonb_build_object('action', 'reschedule_delivery'));
    end if;
  end if;
  return new;
end $$;
drop trigger if exists deliveries_notify on public.deliveries;
create trigger deliveries_notify after insert or update on public.deliveries
  for each row execute function public.os_notify_deliveries();

-- ── Tasks: assigned to someone; completed by the assignee ────────────────────
create or replace function public.os_notify_tasks()
returns trigger language plpgsql security definer set search_path = public as $$
declare d jsonb := jsonb_build_object('route', 'tasks', 'entity_id', new.id, 'action', 'open_task');
begin
  if new.assignee_user_id is not null and (tg_op = 'INSERT' or new.assignee_user_id is distinct from old.assignee_user_id) then
    perform public.os_notify(new.assignee_user_id, new.business_id, 'task_assigned',
      'New task: ' || new.title, 'مهمة جديدة: ' || new.title,
      case when new.due_date is not null then 'Due ' || to_char(new.due_date, 'DD Mon') || '. Priority: ' || new.priority || '.'
           else 'Priority: ' || new.priority || '.' end,
      case when new.due_date is not null then 'الموعد ' || to_char(new.due_date, 'DD/MM') || '.' else 'بدون موعد محدد.' end, d);
  end if;
  if tg_op = 'UPDATE' and new.status = 'done' and old.status <> 'done' and new.created_by is distinct from new.assignee_user_id then
    perform public.os_notify(new.created_by, new.business_id, 'task_done',
      'Task done: ' || new.title, 'تم إنجاز المهمة: ' || new.title,
      'Marked complete by the assignee.', 'أنهاها المسؤول عنها.', d);
  end if;
  return new;
end $$;
drop trigger if exists tasks_notify on public.tasks;
create trigger tasks_notify after insert or update on public.tasks
  for each row execute function public.os_notify_tasks();

-- ── Deals: won ───────────────────────────────────────────────────────────────
create or replace function public.os_notify_deals()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.stage = 'won' and (tg_op = 'INSERT' or old.stage is distinct from 'won') then
    perform public.os_notify_managers(new.business_id, 'deal_won',
      'Deal won: ' || new.title, 'تم كسب صفقة: ' || new.title,
      new.value || ' ' || new.currency_code || ' — create the invoice to get paid.',
      new.value || ' ' || new.currency_code || ' — أنشئ الفاتورة لتحصيل المبلغ.',
      jsonb_build_object('route', 'crm', 'entity_id', new.id, 'action', 'invoice_deal'));
  end if;
  return new;
end $$;
drop trigger if exists deals_notify on public.deals;
create trigger deals_notify after insert or update of stage on public.deals
  for each row execute function public.os_notify_deals();

-- ── Follow-ups assigned to someone else ───────────────────────────────────────
create or replace function public.os_notify_activities()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.assignee_user_id is not null and (tg_op = 'INSERT' or new.assignee_user_id is distinct from old.assignee_user_id) then
    perform public.os_notify(new.assignee_user_id, new.business_id, 'followup_assigned',
      'Follow-up: ' || new.title, 'متابعة: ' || new.title,
      coalesce('Due ' || to_char(new.due_at at time zone 'Africa/Cairo', 'DD Mon HH24:MI') || '.', 'No due time.'),
      coalesce('الموعد ' || to_char(new.due_at at time zone 'Africa/Cairo', 'DD/MM HH24:MI') || '.', 'بدون موعد.'),
      jsonb_build_object('route', 'followups', 'entity_id', new.id, 'action', 'open_followup'));
  end if;
  return new;
end $$;
drop trigger if exists activities_notify on public.activities;
create trigger activities_notify after insert or update of assignee_user_id on public.activities
  for each row execute function public.os_notify_activities();

-- ── Leave: requested → managers; decided → the requester ──────────────────────
create or replace function public.os_notify_leave()
returns trigger language plpgsql security definer set search_path = public as $$
declare who text; d jsonb := jsonb_build_object('route', 'leave', 'entity_id', new.id);
begin
  if tg_op = 'INSERT' then
    select coalesce(display_name, 'A team member') into who from public.business_members
     where business_id = new.business_id and user_id = new.user_id;
    perform public.os_notify_managers(new.business_id, 'leave_requested',
      'Leave request — ' || coalesce(who, 'A team member'), 'طلب إجازة — ' || coalesce(who, 'أحد أعضاء الفريق'),
      new.kind || ' leave, ' || to_char(new.start_date, 'DD Mon') || ' → ' || to_char(new.end_date, 'DD Mon') || '. Approve or reject.',
      'إجازة من ' || to_char(new.start_date, 'DD/MM') || ' إلى ' || to_char(new.end_date, 'DD/MM') || '. وافق أو ارفض.',
      d || jsonb_build_object('action', 'decide_leave'));
  elsif new.status in ('approved','rejected') and old.status is distinct from new.status then
    perform public.os_notify(new.user_id, new.business_id, 'leave_' || new.status,
      case when new.status = 'approved' then 'Leave approved' else 'Leave not approved' end,
      case when new.status = 'approved' then 'تمت الموافقة على الإجازة' else 'لم تتم الموافقة على الإجازة' end,
      to_char(new.start_date, 'DD Mon') || ' → ' || to_char(new.end_date, 'DD Mon') || '.',
      to_char(new.start_date, 'DD/MM') || ' → ' || to_char(new.end_date, 'DD/MM') || '.', d);
  end if;
  return new;
end $$;
drop trigger if exists leave_notify on public.leave_requests;
create trigger leave_notify after insert or update of status on public.leave_requests
  for each row execute function public.os_notify_leave();

-- ── Stock: a tracked product drops to its reorder point ──────────────────────
create or replace function public.os_notify_low_stock()
returns trigger language plpgsql security definer set search_path = public as $$
declare th numeric := coalesce(new.low_stock_threshold, 5);
begin
  if new.track_stock and new.stock_qty <= th and old.stock_qty > th then
    perform public.os_notify_managers(new.business_id, 'stock_low',
      'Running low: ' || new.name, 'المخزون منخفض: ' || new.name,
      new.stock_qty || ' left (reorder point ' || th || '). Restock before you run out.',
      'متبقٍ ' || new.stock_qty || ' (حد الطلب ' || th || '). أعد التوريد قبل النفاد.',
      jsonb_build_object('route', 'inventory', 'entity_id', new.id, 'action', 'restock'));
  end if;
  return new;
end $$;
drop trigger if exists products_low_stock_notify on public.products;
create trigger products_low_stock_notify after update of stock_qty on public.products
  for each row execute function public.os_notify_low_stock();

-- ── Push delivery queue (backend, service role) ───────────────────────────────
-- Claims undelivered rows atomically so two sweeps never push the same row twice.
create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     -- Only rows the database wrote. API-sent types push inline, and rows
                     -- from an older backend (no pushed_at) must never be pushed twice.
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

-- ── Daily digest (run by the daily job) ───────────────────────────────────────
create or replace function public.os_daily_digest()
returns jsonb language plpgsql security definer set search_path = public as $$
declare r record; today date := public.business_today(); n_tasks int := 0; n_follow int := 0; n_stuck int := 0; n_leave int := 0;
begin
  -- Each person: tasks due today or overdue.
  for r in select business_id, assignee_user_id as uid, count(*) c, count(*) filter (where due_date < today) late
             from public.tasks where status <> 'done' and due_date <= today and assignee_user_id is not null
            group by 1, 2 loop
    insert into public.notifications (user_id, business_id, type, title_en, title_ar, body_en, body_ar, data)
    values (r.uid, r.business_id, 'tasks_due', r.c || ' task(s) need you today', 'لديك ' || r.c || ' مهمة اليوم',
            case when r.late > 0 then r.late || ' already overdue.' else 'Plan your day in Raqimo.' end,
            case when r.late > 0 then r.late || ' متأخرة بالفعل.' else 'نظّم يومك في رقيمو.' end,
            jsonb_build_object('type', 'tasks_due', 'route', 'tasks', 'action', 'open_my_tasks'));
    n_tasks := n_tasks + 1;
  end loop;
  -- Each person: follow-ups due today or overdue.
  for r in select business_id, assignee_user_id as uid, count(*) c
             from public.activities where done_at is null and assignee_user_id is not null
              and (due_at at time zone 'Africa/Cairo')::date <= today
            group by 1, 2 loop
    insert into public.notifications (user_id, business_id, type, title_en, title_ar, body_en, body_ar, data)
    values (r.uid, r.business_id, 'followups_due', r.c || ' follow-up(s) due', 'لديك ' || r.c || ' متابعة مستحقة',
            'Customers waiting to hear from you.', 'عملاء ينتظرون تواصلك.',
            jsonb_build_object('type', 'followups_due', 'route', 'followups', 'action', 'open_followups'));
    n_follow := n_follow + 1;
  end loop;
  -- Managers: deliveries not moving for 24h; leave waiting for a decision.
  for r in select business_id, count(*) c from public.deliveries
            where status in ('pending','assigned') and updated_at < now() - interval '24 hours' group by 1 loop
    perform public.os_notify_managers(r.business_id, 'deliveries_stuck',
      r.c || ' delivery(ies) not moving', r.c || ' توصيلة متوقفة',
      'Pending or assigned for more than a day. Reassign or contact the courier.',
      'معلّقة منذ أكثر من يوم. أعد التعيين أو تواصل مع المندوب.',
      jsonb_build_object('route', 'deliveries', 'action', 'open_deliveries'));
    n_stuck := n_stuck + 1;
  end loop;
  for r in select business_id, count(*) c from public.leave_requests
            where status = 'pending' and created_at < now() - interval '24 hours' group by 1 loop
    perform public.os_notify_managers(r.business_id, 'leave_pending',
      r.c || ' leave request(s) waiting', r.c || ' طلب إجازة بانتظارك',
      'Your team is waiting for an answer.', 'فريقك ينتظر ردك.',
      jsonb_build_object('route', 'leave', 'action', 'decide_leave'));
    n_leave := n_leave + 1;
  end loop;
  return jsonb_build_object('tasks', n_tasks, 'followups', n_follow, 'stuck_deliveries', n_stuck, 'pending_leave', n_leave);
end $$;
revoke all on function public.os_daily_digest() from public, anon, authenticated;
grant execute on function public.os_daily_digest() to service_role;
