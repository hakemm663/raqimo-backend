-- Work modes, breaks and second sessions: the database decides, not the client.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('ad000000-0000-0000-0000-000000000001', 'owner@wm.test'), ('ad000000-0000-0000-0000-000000000002', 'onsite@wm.test'),
  ('ad000000-0000-0000-0000-000000000003', 'remote@wm.test'), ('ad000000-0000-0000-0000-000000000004', 'hybrid@wm.test'),
  ('ad000000-0000-0000-0000-000000000005', 'stranger@wm.test') on conflict do nothing;
begin;
insert into public.businesses (id, owner_id, name, geofence_lat, geofence_lng, geofence_radius_m)
values ('cd000000-0000-0000-0000-000000000001', 'ad000000-0000-0000-0000-000000000001', 'Modes Co', 30.05, 31.23, 150);
insert into public.business_members (business_id, user_id, role)
select 'cd000000-0000-0000-0000-000000000001', ('ad000000-0000-0000-0000-00000000000' || n)::uuid, 'staff' from generate_series(2, 4) n;
insert into public.employees (business_id, user_id, employee_code, full_name, email, work_mode)
select 'cd000000-0000-0000-0000-000000000001', ('ad000000-0000-0000-0000-00000000000' || n)::uuid, 'x', m, m || '@wm.test', m
  from (values (2, 'onsite'), (3, 'remote'), (4, 'hybrid')) v(n, m);

create function pg_temp.fails(q text, h text) returns void language plpgsql as $$
declare got text;
begin
  execute q; raise exception 'FAIL allowed: %', q using errcode = 'P0002';
exception when sqlstate 'P0001' then
  get stacked diagnostics got = pg_exception_hint;
  if got <> h then raise exception 'FAIL % gave % not %', q, got, h using errcode = 'P0002'; end if;
end $$;
set local role authenticated;
do $$
declare a public.attendance; b text := '''cd000000-0000-0000-0000-000000000001'''; me text := 'ad000000-0000-0000-0000-00000000000';
begin
  perform set_config('request.jwt.claim.sub', me || '2', true);
  perform pg_temp.fails(format('select public.attendance_clock_in(%s)', b), 'location_required');
  perform pg_temp.fails(format('select public.attendance_clock_in(%s, ''onsite'', 30.2, 31.4)', b), 'outside_geofence');
  perform pg_temp.fails(format('select public.attendance_clock_in(%s, ''remote'')', b), 'remote_not_allowed');
  perform pg_temp.fails(format('insert into public.attendance (business_id, work_mode) values (%s, ''remote'')', b), 'remote_not_allowed');
  a := public.attendance_clock_in('cd000000-0000-0000-0000-000000000001', 'onsite', 30.0501, 31.23);
  if a.within_geofence is not true or a.work_mode <> 'onsite' then raise exception 'FAIL on-site %', a; end if;
  raise notice 'PASS on-site needs the workplace and cannot choose remote, even straight to the table';

  perform pg_temp.fails('update public.attendance set break_minutes = 0, work_mode = ''remote''', 'attendance_locked');
  begin
    insert into public.attendance_breaks (attendance_id, business_id, user_id, kind) values (a.id, a.business_id, a.user_id, 'lunch');
    raise exception 'FAIL client wrote a break' using errcode = 'P0002';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS break and mode columns are not client-writable';

  perform set_config('request.jwt.claim.sub', me || '3', true);
  insert into public.attendance (business_id, lat, lng) values ('cd000000-0000-0000-0000-000000000001', 29.9, 31.0) returning * into a;
  if a.work_mode <> 'remote' or a.lat is not null then raise exception 'FAIL remote kept a location %', a; end if;
  raise notice 'PASS an older app checks a remote employee in, and their location is not stored';

  perform set_config('request.jwt.claim.sub', me || '4', true);
  perform pg_temp.fails(format('select public.attendance_break_start(%s, ''lunch'')', b), 'not_on_shift');
  perform public.attendance_clock_in('cd000000-0000-0000-0000-000000000001', 'remote');
  perform pg_temp.fails(format('select public.attendance_clock_in(%s, ''remote'')', b), 'already_on_shift');
  perform public.attendance_break_start('cd000000-0000-0000-0000-000000000001', 'lunch');
  perform pg_temp.fails(format('select public.attendance_break_start(%s, ''short'')', b), 'already_on_break');
  perform pg_temp.fails(format('select public.attendance_break_start(%s, ''nap'')', b), 'break_kind_invalid');
end $$;
-- Move the clock: in 4 h ago, lunch started 60 minutes ago.
reset role;
select set_config('raqimo.attendance', 'on', true);
update public.attendance set clock_in_at = now() - interval '4 hours' where user_id = 'ad000000-0000-0000-0000-000000000004';
update public.attendance_breaks set started_at = now() - interval '60 minutes';
select set_config('raqimo.attendance', '', true);
set local role authenticated;
do $$
declare a public.attendance;
begin
  a := public.attendance_clock_out('cd000000-0000-0000-0000-000000000001');
  if a.break_minutes <> 60 or exists (select 1 from public.attendance_breaks where ended_at is null) then raise exception 'FAIL check-out left a break open %', a; end if;
  raise notice 'PASS checking out ends the break and totals it';
  perform pg_temp.fails('select public.attendance_clock_in(''cd000000-0000-0000-0000-000000000001'', ''onsite'', 30.2, 31.4)', 'outside_geofence');
  a := public.attendance_clock_in('cd000000-0000-0000-0000-000000000001', 'onsite', 30.05, 31.23);
  if a.clock_out_at is not null or a.work_mode <> 'hybrid' or a.break_minutes <> 60 then raise exception 'FAIL second session %', a; end if;
  if (select count(*) from public.attendance) <> 1 or (select count(*) from public.attendance_breaks where kind = 'away') <> 1 then raise exception 'FAIL second session rows'; end if;
  raise notice 'PASS a second session reopens the same day, checked again, and marks it hybrid';
  perform set_config('request.jwt.claim.sub', 'ad000000-0000-0000-0000-000000000005', true);
  perform pg_temp.fails('select public.attendance_clock_in(''cd000000-0000-0000-0000-000000000001'', ''remote'')', 'not_a_member');
  if (select count(*) from public.attendance_breaks) <> 0 then raise exception 'FAIL a stranger sees breaks'; end if;
  perform set_config('request.jwt.claim.sub', 'ad000000-0000-0000-0000-000000000001', true);
  if (select count(*) from public.attendance_breaks) <> 2 then raise exception 'FAIL the owner does not see the team''s breaks'; end if;
  raise notice 'PASS strangers are out, the owner sees the team';
end $$;
reset role;
-- A night shift keeps its day; a forgotten check-out does not block the next one.
select set_config('raqimo.attendance', 'on', true);
update public.attendance set work_date = work_date - 1, clock_in_at = now() - interval '15 hours', clock_out_at = null where user_id = 'ad000000-0000-0000-0000-000000000003';
update public.attendance set work_date = work_date - 1, clock_in_at = now() - interval '20 hours', clock_out_at = null where user_id = 'ad000000-0000-0000-0000-000000000002';
select set_config('raqimo.attendance', '', true);
set local role authenticated;
do $$
begin
  perform set_config('request.jwt.claim.sub', 'ad000000-0000-0000-0000-000000000003', true);
  if (public.attendance_clock_out('cd000000-0000-0000-0000-000000000001')).work_date <> public.business_today() - 1 then raise exception 'FAIL night shift'; end if;
  perform set_config('request.jwt.claim.sub', 'ad000000-0000-0000-0000-000000000002', true);
  if (public.attendance_clock_in('cd000000-0000-0000-0000-000000000001', 'onsite', 30.05, 31.23)).work_date <> public.business_today() then raise exception 'FAIL new day'; end if;
  raise notice 'PASS night shift closes on its own day; a forgotten check-out does not block today';
end $$;
rollback;
