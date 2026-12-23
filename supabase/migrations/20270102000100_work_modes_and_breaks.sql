-- Work modes (on-site, remote, hybrid), breaks, and more than one session a day.
--
-- `attendance` stays one row per person per day: first check-in, last check-out.
-- Time away inside the day is a row in `attendance_breaks`; checking in again after a
-- check-out is recorded there too ('away'), so worked = out - in - breaks, always.
-- Clients never write breaks. They call the four functions below, which use the caller's
-- identity and the database clock.

alter table public.employees add column if not exists work_mode text not null default 'onsite';
alter table public.employees drop constraint if exists employees_work_mode_check;
alter table public.employees add constraint employees_work_mode_check check (work_mode in ('onsite','remote','hybrid'));

-- The day's mode: 'hybrid' when someone worked both ways on the same day.
alter table public.attendance add column if not exists work_mode text not null default 'onsite';
alter table public.attendance drop constraint if exists attendance_work_mode_check;
alter table public.attendance add constraint attendance_work_mode_check check (work_mode in ('onsite','remote','hybrid'));
alter table public.attendance add column if not exists break_minutes int not null default 0;

create table if not exists public.attendance_breaks (
  id uuid primary key default gen_random_uuid(),
  attendance_id uuid not null references public.attendance(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('lunch','prayer','short','other','away')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  check (ended_at is null or ended_at >= started_at)
);
create index if not exists attendance_breaks_attendance_idx on public.attendance_breaks (attendance_id, started_at);
create index if not exists attendance_breaks_business_idx on public.attendance_breaks (business_id, started_at);
create unique index if not exists attendance_breaks_one_open_uidx on public.attendance_breaks (attendance_id) where ended_at is null;

alter table public.attendance_breaks enable row level security;
revoke all on public.attendance_breaks from anon, authenticated;
grant select on public.attendance_breaks to authenticated;
grant all on public.attendance_breaks to service_role;
drop policy if exists attendance_breaks_read on public.attendance_breaks;
create policy attendance_breaks_read on public.attendance_breaks for select using (
  user_id = auth.uid() or public.has_business_role(business_id, array['owner','admin']));

-- ── How this person may work ─────────────────────────────────────────────────
-- Someone with no employee record (the owner) may work either way.
create or replace function public.os_work_mode(p_business_id uuid, p_user_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce((select work_mode from public.employees where business_id = p_business_id and user_id = p_user_id), 'hybrid')
$$;
revoke all on function public.os_work_mode(uuid, uuid) from public, anon, authenticated;

-- Checks one check-in: may they work this way, and are they where they say?
-- Returns the distance from the workplace, or null when none applies.
create or replace function public.os_check_in_place(p_business_id uuid, p_user_id uuid, p_mode text, p_lat double precision, p_lng double precision)
returns int language plpgsql stable security definer set search_path = public as $$
declare b record; d double precision; allowed text := public.os_work_mode(p_business_id, p_user_id);
begin
  if p_mode not in ('onsite','remote') then
    raise exception 'Choose on-site or remote.' using errcode = 'P0001', hint = 'work_mode_invalid';
  end if;
  if p_mode = 'remote' then
    if allowed = 'onsite' then
      raise exception 'You are set to work on-site. Ask your manager to allow remote work.' using errcode = 'P0001', hint = 'remote_not_allowed';
    end if;
    return null;
  end if;
  select geofence_lat, geofence_lng, coalesce(geofence_radius_m, 150) as r into b from public.businesses where id = p_business_id;
  if b.geofence_lat is null then return null; end if;
  if p_lat is null or p_lng is null then
    raise exception 'Your location is needed to check in at this workplace.' using errcode = 'P0001', hint = 'location_required';
  end if;
  d := 6371000 * 2 * asin(sqrt(
         power(sin(radians(p_lat - b.geofence_lat) / 2), 2)
       + cos(radians(b.geofence_lat)) * cos(radians(p_lat)) * power(sin(radians(p_lng - b.geofence_lng) / 2), 2)));
  if d > b.r then
    raise exception 'You are % m from the workplace (allowed: % m).', round(d), b.r using errcode = 'P0001', hint = 'outside_geofence';
  end if;
  return round(d);
end $$;
revoke all on function public.os_check_in_place(uuid, uuid, text, double precision, double precision) from public, anon, authenticated;

-- ── The day row: stamped by the database whoever writes it ───────────────────
-- Security definer: it reads the person's mode and the workplace whatever their role.
-- `raqimo.attendance` marks writes from the functions below; the API cannot set it.
create or replace function public.os_attendance_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
declare s record; local_now timestamp; diff int; mode text;
  ours boolean := coalesce(current_setting('raqimo.attendance', true), '') = 'on';
begin
  if tg_op = 'UPDATE' then
    if not ours and not public.has_business_role(new.business_id, array['owner','admin']) then
      if new.clock_in_at <> old.clock_in_at or new.work_date <> old.work_date or new.user_id <> old.user_id
         or new.business_id <> old.business_id or new.lat is distinct from old.lat or new.lng is distinct from old.lng
         or new.late_minutes <> old.late_minutes or new.distance_m is distinct from old.distance_m
         or new.within_geofence is distinct from old.within_geofence
         or new.work_mode <> old.work_mode or new.break_minutes <> old.break_minutes then
        raise exception 'Attendance times are recorded automatically.' using errcode = 'P0001', hint = 'attendance_locked';
      end if;
      if old.clock_out_at is not null then
        raise exception 'You already clocked out today.' using errcode = 'P0001', hint = 'attendance_closed';
      end if;
      if new.clock_out_at is not null then new.clock_out_at := now(); end if;
    end if;
    return new;
  end if;

  new.clock_in_at := now();
  new.work_date := public.business_today();
  new.clock_out_at := null;
  new.break_minutes := 0;

  -- A remote employee is remote even when an older app does not say so.
  mode := case when public.os_work_mode(new.business_id, new.user_id) = 'remote' then 'remote' else new.work_mode end;
  new.work_mode := mode;
  new.distance_m := public.os_check_in_place(new.business_id, new.user_id, mode, new.lat, new.lng);
  new.within_geofence := case when new.distance_m is null then null else true end;
  -- Remote work never stores where the person is.
  if mode = 'remote' then new.lat := null; new.lng := null; end if;

  select st.start_time, st.work_days, st.grace_minutes into s
    from public.employees e join public.shift_templates st on st.id = e.shift_id
   where e.business_id = new.business_id and e.user_id = new.user_id;
  local_now := now() at time zone 'Africa/Cairo';
  new.late_minutes := 0;
  if s.start_time is not null and extract(dow from local_now)::smallint = any(s.work_days) then
    diff := floor(extract(epoch from (local_now::time - s.start_time)) / 60);
    new.late_minutes := case when diff > s.grace_minutes then diff else 0 end;
  end if;
  return new;
end $$;

-- Checking out ends an open break, whichever way the check-out was written.
create or replace function public.os_attendance_end_break()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.attendance_breaks set ended_at = greatest(started_at, new.clock_out_at)
   where attendance_id = new.id and ended_at is null;
  return null;
end $$;
drop trigger if exists attendance_end_break on public.attendance;
create trigger attendance_end_break after update of clock_out_at on public.attendance
  for each row when (old.clock_out_at is null and new.clock_out_at is not null) execute function public.os_attendance_end_break();

-- The day's break total follows the breaks.
create or replace function public.os_attendance_break_total()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform set_config('raqimo.attendance', 'on', true);
  update public.attendance a set break_minutes = coalesce((
    select round(sum(extract(epoch from (b.ended_at - b.started_at))) / 60) from public.attendance_breaks b
     where b.attendance_id = a.id and b.ended_at is not null), 0)
   where a.id = new.attendance_id;
  perform set_config('raqimo.attendance', '', true);
  return null;
end $$;
drop trigger if exists attendance_break_total on public.attendance_breaks;
create trigger attendance_break_total after insert or update on public.attendance_breaks
  for each row execute function public.os_attendance_break_total();

-- ── What people do ───────────────────────────────────────────────────────────
-- The caller's open day. A shift that passes midnight stays open for 16 hours;
-- after that it is a forgotten check-out and does not block a new day.
create or replace function public.os_open_attendance(p_business_id uuid)
returns public.attendance language sql stable security definer set search_path = public as $$
  select * from public.attendance
   where business_id = p_business_id and user_id = auth.uid() and clock_out_at is null and clock_in_at > now() - interval '16 hours'
   order by clock_in_at desc limit 1
$$;
revoke all on function public.os_open_attendance(uuid) from public, anon, authenticated;

create or replace function public.attendance_clock_in(p_business_id uuid, p_mode text default null, p_lat double precision default null, p_lng double precision default null)
returns public.attendance language plpgsql security definer set search_path = public as $$
declare a public.attendance; allowed text; mode text; dist int;
begin
  if auth.uid() is null or not public.is_business_member(p_business_id) then
    raise exception 'You are not a member of this business.' using errcode = 'P0001', hint = 'not_a_member';
  end if;
  perform pg_advisory_xact_lock(hashtext('attendance:' || p_business_id || auth.uid()));
  a := public.os_open_attendance(p_business_id);
  if a.id is not null then
    raise exception 'You are already checked in.' using errcode = 'P0001', hint = 'already_on_shift';
  end if;
  allowed := public.os_work_mode(p_business_id, auth.uid());
  mode := case when allowed = 'remote' then 'remote' else coalesce(p_mode, 'onsite') end;

  select * into a from public.attendance
   where business_id = p_business_id and user_id = auth.uid() and work_date = public.business_today() for update;
  if a.id is null then
    insert into public.attendance (business_id, user_id, work_mode, lat, lng)
    values (p_business_id, auth.uid(), mode, p_lat, p_lng) returning * into a;
    return a;
  end if;

  -- Back after checking out: the time between is time away, and the day opens again.
  dist := public.os_check_in_place(p_business_id, auth.uid(), mode, p_lat, p_lng);
  insert into public.attendance_breaks (attendance_id, business_id, user_id, kind, started_at, ended_at)
  values (a.id, a.business_id, a.user_id, 'away', a.clock_out_at, now());
  perform set_config('raqimo.attendance', 'on', true);
  update public.attendance set clock_out_at = null,
         work_mode = case when work_mode = mode then mode else 'hybrid' end,
         lat = case when mode = 'onsite' then p_lat else lat end,
         lng = case when mode = 'onsite' then p_lng else lng end,
         distance_m = case when mode = 'onsite' then dist else distance_m end,
         within_geofence = case when mode = 'onsite' and dist is not null then true else within_geofence end
   where id = a.id returning * into a;
  perform set_config('raqimo.attendance', '', true);
  return a;
end $$;

create or replace function public.attendance_break_start(p_business_id uuid, p_kind text)
returns public.attendance language plpgsql security definer set search_path = public as $$
declare a public.attendance;
begin
  if p_kind is null or p_kind not in ('lunch','prayer','short','other') then
    raise exception 'Choose the kind of break.' using errcode = 'P0001', hint = 'break_kind_invalid';
  end if;
  a := public.os_open_attendance(p_business_id);
  if a.id is null then raise exception 'Check in first.' using errcode = 'P0001', hint = 'not_on_shift'; end if;
  begin
    insert into public.attendance_breaks (attendance_id, business_id, user_id, kind) values (a.id, a.business_id, a.user_id, p_kind);
  exception when unique_violation then
    raise exception 'You are already on a break.' using errcode = 'P0001', hint = 'already_on_break';
  end;
  return a;
end $$;

create or replace function public.attendance_break_end(p_business_id uuid)
returns public.attendance language plpgsql security definer set search_path = public as $$
declare a public.attendance;
begin
  a := public.os_open_attendance(p_business_id);
  update public.attendance_breaks set ended_at = now() where attendance_id = a.id and ended_at is null;
  if not found then raise exception 'You are not on a break.' using errcode = 'P0001', hint = 'not_on_break'; end if;
  select * into a from public.attendance where id = a.id;
  return a;
end $$;

create or replace function public.attendance_clock_out(p_business_id uuid)
returns public.attendance language plpgsql security definer set search_path = public as $$
declare a public.attendance;
begin
  a := public.os_open_attendance(p_business_id);
  if a.id is null then raise exception 'You are not checked in.' using errcode = 'P0001', hint = 'not_on_shift'; end if;
  update public.attendance set clock_out_at = now() where id = a.id;
  select * into a from public.attendance where id = a.id;
  return a;
end $$;

do $$
declare f text;
begin
  foreach f in array array['attendance_clock_in(uuid, text, double precision, double precision)', 'attendance_break_start(uuid, text)',
                           'attendance_break_end(uuid)', 'attendance_clock_out(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
