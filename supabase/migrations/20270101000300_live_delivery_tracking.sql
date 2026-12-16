-- Live delivery tracking (Talabat-style): the database does the work.
--
-- On every courier GPS ping it:
--   * computes the ETA from the distance to the destination (city speed with a
--     road factor) — clients no longer have to send one;
--   * moves picked_up → in_transit once the courier leaves the shop geofence;
--   * stamps arrived_at when the courier is within 150 m of the customer and
--     alerts the owner/admins once.
-- The customer can share their exact location from the tracking link, and the
-- public status now returns the shop, the destination and the courier's first
-- name so the tracking page can draw the whole trip.

alter table public.deliveries
  add column if not exists arrived_at timestamptz,
  add column if not exists dest_source text check (dest_source in ('dispatcher', 'customer'));

-- Great-circle distance in km.
create or replace function public.geo_km(a_lat double precision, a_lng double precision, b_lat double precision, b_lng double precision)
returns double precision language sql immutable parallel safe as $$
  select 6371.0 * 2 * asin(sqrt(
    power(sin(radians(b_lat - a_lat) / 2), 2)
    + cos(radians(a_lat)) * cos(radians(b_lat)) * power(sin(radians(b_lng - a_lng) / 2), 2)));
$$;

-- The customer's own pin from the tracking link is allowed past the courier
-- guard (it runs with no signed-in user). Same rules otherwise.
create or replace function public.os_delivery_courier_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.status = 'delivered' and old.status is distinct from 'delivered' then
    new.delivered_at := coalesce(new.delivered_at, now());
  end if;
  if new.last_lat is distinct from old.last_lat or new.last_lng is distinct from old.last_lng then
    new.last_seen_at := now();
  end if;
  if coalesce(current_setting('raqimo.customer_pin', true), '') = 'on' then
    return new;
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

-- Runs after the guard (triggers fire in name order: courier_guard < live).
create or replace function public.os_delivery_live()
returns trigger language plpgsql security definer set search_path = public as $$
declare km double precision; shop record;
begin
  if new.status not in ('picked_up', 'in_transit') or new.last_lat is null or new.last_lng is null then
    return new;
  end if;
  if new.dest_lat is not null and new.dest_lng is not null then
    km := public.geo_km(new.last_lat, new.last_lng, new.dest_lat, new.dest_lng);
    -- 1.35 road factor over the straight line, 22 km/h average city speed.
    new.eta_minutes := greatest(1, ceil(km * 1.35 / 22.0 * 60))::int;
    if km <= 0.15 and new.arrived_at is null then
      new.arrived_at := now();
    end if;
  end if;
  if new.status = 'picked_up' then
    select geofence_lat, geofence_lng, coalesce(geofence_radius_m, 150) as r into shop
      from public.businesses where id = new.business_id;
    if shop.geofence_lat is not null
       and public.geo_km(new.last_lat, new.last_lng, shop.geofence_lat, shop.geofence_lng) * 1000 > greatest(shop.r, 300) then
      new.status := 'in_transit';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists deliveries_live on public.deliveries;
create trigger deliveries_live before update of last_lat, last_lng, dest_lat, dest_lng, status on public.deliveries
  for each row execute function public.os_delivery_live();

-- "Courier is arriving" — once per delivery.
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type = any (array[
  'invoice_viewed','payment_received','overdue_alert','installment_due','subscription_activated','account_health','invoice_created','overdue_digest','general','order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed','deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned','followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low','team_joined','task_mention','task_comment','conversation_assigned','inbox_sla_breached','channel_error','channel_token_expiring','deals_stale','followups_overdue','invoice_recurring_created','invoice_recurring_failed','budget_warning','budget_exceeded','expense_unusual',
  'welcome','trial_day','trial_ended','proposal_accepted','proposal_rejected','proposal_expired','proposals_expiring',
  'delivery_arriving'
]::text[]));

create or replace function public.os_notify_delivery_arrival()
returns trigger language plpgsql security definer set search_path = public as $$
declare who text := coalesce(nullif(new.recipient_name, ''), 'the customer');
begin
  if new.arrived_at is not null and old.arrived_at is null then
    perform public.os_alert_managers(new.business_id, 'delivery_arriving',
      'Courier arriving — ' || who, 'المندوب وصل — ' || who,
      'Within 150 m of the drop-off.', 'على بعد أقل من 150 متر من العنوان.',
      jsonb_build_object('route', 'deliveries', 'entity_id', new.id, 'action', 'open_delivery'));
  end if;
  return new;
end $$;

drop trigger if exists deliveries_arrival_notify on public.deliveries;
create trigger deliveries_arrival_notify after update of arrived_at on public.deliveries
  for each row execute function public.os_notify_delivery_arrival();

-- Public status: the whole trip for the tracking page.
drop function if exists public.public_delivery_status(text);
create function public.public_delivery_status(p_token text)
returns table(
  status text, eta_minutes integer, last_lat double precision, last_lng double precision,
  last_seen_at timestamptz, delivered_at timestamptz, business_name text,
  dest_lat double precision, dest_lng double precision, shop_lat double precision, shop_lng double precision,
  arrived_at timestamptz, courier_name text, dest_source text)
language sql stable security definer set search_path = public as $$
  select d.status, d.eta_minutes,
         case when d.status in ('picked_up','in_transit') then d.last_lat end,
         case when d.status in ('picked_up','in_transit') then d.last_lng end,
         d.last_seen_at, d.delivered_at, coalesce(b.business_name, b.name),
         case when d.status not in ('delivered','cancelled') then d.dest_lat end,
         case when d.status not in ('delivered','cancelled') then d.dest_lng end,
         b.geofence_lat, b.geofence_lng,
         d.arrived_at,
         nullif(split_part(coalesce(m.display_name, ''), ' ', 1), ''),
         d.dest_source
  from public.deliveries d
  join public.businesses b on b.id = d.business_id
  left join public.business_members m on m.business_id = d.business_id and m.user_id = d.courier_user_id
  where d.tracking_token = p_token and length(p_token) >= 24;
$$;
revoke execute on function public.public_delivery_status(text) from public, anon, authenticated;

-- The customer shares their exact location from the tracking link.
create or replace function public.public_delivery_set_destination(p_token text, p_lat double precision, p_lng double precision)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if length(coalesce(p_token, '')) < 24 or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    return false;
  end if;
  perform set_config('raqimo.customer_pin', 'on', true);
  update public.deliveries set dest_lat = p_lat, dest_lng = p_lng, dest_source = 'customer'
   where tracking_token = p_token and status in ('pending', 'assigned', 'picked_up', 'in_transit');
  get diagnostics n = row_count;
  perform set_config('raqimo.customer_pin', '', true);
  return n > 0;
end $$;
revoke execute on function public.public_delivery_set_destination(text, double precision, double precision) from public, anon, authenticated;
