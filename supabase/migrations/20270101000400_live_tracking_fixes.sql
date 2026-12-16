-- Fixes for 20270101000300_live_delivery_tracking, found by testing it live:
--  * the arrival alert never fired: "after update OF arrived_at" only runs when
--    the UPDATE statement itself names arrived_at, but a BEFORE trigger sets it;
--  * the courier's first name was empty when the member has no display name —
--    fall back to their profile name.

drop trigger if exists deliveries_arrival_notify on public.deliveries;
create trigger deliveries_arrival_notify after update on public.deliveries
  for each row when (new.arrived_at is not null and old.arrived_at is null)
  execute function public.os_notify_delivery_arrival();

create or replace function public.public_delivery_status(p_token text)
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
         nullif(split_part(coalesce(nullif(m.display_name, ''), p.full_name, ''), ' ', 1), ''),
         d.dest_source
  from public.deliveries d
  join public.businesses b on b.id = d.business_id
  left join public.business_members m on m.business_id = d.business_id and m.user_id = d.courier_user_id
  left join public.profiles p on p.id = d.courier_user_id
  where d.tracking_token = p_token and length(p_token) >= 24;
$$;
revoke execute on function public.public_delivery_status(text) from public, anon, authenticated;
