-- Raqimo v2 — role-scoped access for employee roles (sales / courier / staff).
-- Additive only. Field roles (courier, staff) never read the finance ledger;
-- sales never reads expenses. Employee self-service rows can only change the
-- fields that are theirs to change. Geofence is computed by the database.

-- ── Columns ───────────────────────────────────────────────────────────────
alter table public.deliveries add column if not exists recipient_name text;
alter table public.deliveries add column if not exists recipient_phone text;
alter table public.business_members add column if not exists display_name text;
alter table public.business_members add column if not exists job_title text;

-- ── Finance ledger: hidden from field roles (restrictive = ANDed) ───────────
do $$
declare spec text[]; specs text[][] := array[
  ['invoices', 'courier,staff'],
  ['payments', 'courier,staff'],
  ['expenses', 'courier,staff,sales']];
begin
  foreach spec slice 1 in array specs loop
    if to_regclass('public.' || spec[1]) is not null then
      execute format('drop policy if exists %I on public.%I', spec[1] || '_role_scope', spec[1]);
      execute format('create policy %I on public.%I as restrictive for select to authenticated using (not public.has_business_role(business_id, string_to_array(%L, '','')))',
                     spec[1] || '_role_scope', spec[1], spec[2]);
    end if;
  end loop;
end $$;

drop policy if exists invoice_items_role_scope on public.invoice_items;
create policy invoice_items_role_scope on public.invoice_items as restrictive for select to authenticated
  using (not exists (select 1 from public.invoices i
                     where i.id = invoice_items.invoice_id
                       and public.has_business_role(i.business_id, array['courier','staff'])));

-- Couriers work from the delivery card (recipient + address), not the customer book.
drop policy if exists customers_role_scope on public.customers;
create policy customers_role_scope on public.customers as restrictive for select to authenticated
  using (not public.has_business_role(business_id, array['courier']));

-- The activity feed: field roles see only what they did themselves.
drop policy if exists business_events_role_scope on public.business_events;
create policy business_events_role_scope on public.business_events as restrictive for select to authenticated
  using (not public.has_business_role(business_id, array['courier','staff']) or actor_user_id = auth.uid());

-- ── Self-service column guards ──────────────────────────────────────────────
-- A courier may move their own delivery forward and report position/proof;
-- nothing else on the card is theirs to edit.
create or replace function public.os_delivery_courier_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.status = 'delivered' and old.status is distinct from 'delivered' then
    new.delivered_at := coalesce(new.delivered_at, now());
  end if;
  if new.last_lat is distinct from old.last_lat or new.last_lng is distinct from old.last_lng then
    new.last_seen_at := now();
  end if;
  if public.has_business_role(new.business_id, array['owner','admin','sales','staff']) then
    return new;
  end if;
  if new.business_id <> old.business_id or new.order_id is distinct from old.order_id
     or new.customer_id is distinct from old.customer_id or new.courier_user_id is distinct from old.courier_user_id
     or new.address is distinct from old.address or new.city is distinct from old.city
     or new.dest_lat is distinct from old.dest_lat or new.dest_lng is distinct from old.dest_lng
     or new.recipient_name is distinct from old.recipient_name or new.recipient_phone is distinct from old.recipient_phone
     or new.tracking_token <> old.tracking_token then
    raise exception 'Couriers can only update the delivery status, position and proof.'
      using errcode = 'P0001', hint = 'courier_field_locked';
  end if;
  if old.status in ('delivered','cancelled') and new.status is distinct from old.status then
    raise exception 'This delivery is closed.' using errcode = 'P0001', hint = 'delivery_closed';
  end if;
  if new.status not in ('assigned','picked_up','in_transit','delivered','failed') then
    raise exception 'That status is set by the dispatcher.' using errcode = 'P0001', hint = 'delivery_status_not_allowed';
  end if;
  return new;
end $$;
drop trigger if exists deliveries_courier_guard on public.deliveries;
create trigger deliveries_courier_guard before update on public.deliveries
  for each row execute function public.os_delivery_courier_guard();

-- An assignee who is not a manager may move their task, not rewrite it.
create or replace function public.os_task_assignee_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if public.has_business_role(new.business_id, array['owner','admin']) then return new; end if;
  if new.title is distinct from old.title or new.description is distinct from old.description
     or new.assignee_user_id is distinct from old.assignee_user_id or new.due_date is distinct from old.due_date
     or new.priority is distinct from old.priority or new.project_id is distinct from old.project_id
     or new.deal_id is distinct from old.deal_id or new.customer_id is distinct from old.customer_id then
    -- Self-created tasks (created_by = me) stay fully editable by their author.
    if old.created_by is distinct from auth.uid() then
      raise exception 'Only a manager can change this task''s details.' using errcode = 'P0001', hint = 'task_field_locked';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists tasks_assignee_guard on public.tasks;
create trigger tasks_assignee_guard before update on public.tasks
  for each row execute function public.os_task_assignee_guard();

-- Attendance: the database stamps times and the geofence; an employee can only clock out once.
create or replace function public.os_attendance_stamp()
returns trigger language plpgsql set search_path = public as $$
declare b record; d double precision;
begin
  if tg_op = 'INSERT' then
    new.clock_in_at := now();
    new.work_date := public.business_today();
    new.clock_out_at := null;
  else
    if not public.has_business_role(new.business_id, array['owner','admin']) then
      if new.clock_in_at <> old.clock_in_at or new.work_date <> old.work_date or new.user_id <> old.user_id
         or new.business_id <> old.business_id or new.lat is distinct from old.lat or new.lng is distinct from old.lng then
        raise exception 'Attendance times are recorded automatically.' using errcode = 'P0001', hint = 'attendance_locked';
      end if;
      if old.clock_out_at is not null then
        raise exception 'You already clocked out today.' using errcode = 'P0001', hint = 'attendance_closed';
      end if;
      if new.clock_out_at is not null then new.clock_out_at := now(); end if;
    end if;
    return new;
  end if;
  select geofence_lat, geofence_lng, coalesce(geofence_radius_m, 150) as r into b
    from public.businesses where id = new.business_id;
  if b.geofence_lat is null or new.lat is null or new.lng is null then
    new.within_geofence := null;
  else
    d := 6371000 * 2 * asin(sqrt(
           power(sin(radians(new.lat - b.geofence_lat) / 2), 2)
         + cos(radians(b.geofence_lat)) * cos(radians(new.lat)) * power(sin(radians(new.lng - b.geofence_lng) / 2), 2)));
    new.within_geofence := d <= b.r;
  end if;
  return new;
end $$;
drop trigger if exists attendance_stamp on public.attendance;
create trigger attendance_stamp before insert or update on public.attendance
  for each row execute function public.os_attendance_stamp();

-- Leave decisions are stamped by the database.
create or replace function public.os_leave_decision_stamp()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.status in ('approved','rejected') and old.status is distinct from new.status then
    if old.status <> 'pending' then
      raise exception 'Only pending requests can be decided.' using errcode = 'P0001', hint = 'leave_not_pending';
    end if;
    new.decided_by := auth.uid();
    new.decided_at := now();
  end if;
  return new;
end $$;
drop trigger if exists leave_decision_stamp on public.leave_requests;
create trigger leave_decision_stamp before update on public.leave_requests
  for each row execute function public.os_leave_decision_stamp();
