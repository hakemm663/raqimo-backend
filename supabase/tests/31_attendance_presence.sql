-- Presence on a remote day: counted by the database, never a client's word.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values ('ae000000-0000-0000-0000-000000000001', 'owner@pr.test'), ('ae000000-0000-0000-0000-000000000002', 'staff@pr.test') on conflict do nothing;
begin;
insert into public.businesses (id, owner_id, name) values ('ce000000-0000-0000-0000-000000000001', 'ae000000-0000-0000-0000-000000000001', 'Presence Co');
insert into public.business_members (business_id, user_id, role) values ('ce000000-0000-0000-0000-000000000001', 'ae000000-0000-0000-0000-000000000002', 'staff');
insert into public.employees (business_id, user_id, employee_code, full_name, email, work_mode)
values ('ce000000-0000-0000-0000-000000000001', 'ae000000-0000-0000-0000-000000000002', 'x', 'S', 'staff@pr.test', 'hybrid');
select set_config('request.jwt.claim.sub', 'ae000000-0000-0000-0000-000000000002', true);
set local role authenticated;
do $$ begin
  if public.attendance_ping('ce000000-0000-0000-0000-000000000001') then raise exception 'FAIL counted before check-in'; end if;
  perform public.attendance_clock_in('ce000000-0000-0000-0000-000000000001', 'remote');
  perform public.attendance_ping('ce000000-0000-0000-0000-000000000001');
  perform public.attendance_ping('ce000000-0000-0000-0000-000000000001');
  if (select active_minutes from public.attendance_presence) <> 0 then raise exception 'FAIL two pings in one second counted as a minute'; end if;
  begin
    update public.attendance_presence set active_minutes = 480;
    raise exception 'FAIL client wrote presence' using errcode = 'P0002';
  exception when insufficient_privilege then null; end;
  begin
    perform public.attendance_log_away('ce000000-0000-0000-0000-000000000001', 'lunch');
    raise exception 'FAIL logged a gap that is not there' using errcode = 'P0002';
  exception when sqlstate 'P0001' then null; end;
  raise notice 'PASS minutes cannot be inflated or invented';
end $$;
reset role;
select set_config('raqimo.attendance', 'on', true);
update public.attendance set clock_in_at = now() - interval '3 hours';
select set_config('raqimo.attendance', '', true);
update public.attendance_presence set last_seen_at = now() - interval '40 minutes';
set local role authenticated;
do $$ declare a public.attendance; begin
  a := public.attendance_log_away('ce000000-0000-0000-0000-000000000001', 'lunch');
  if a.break_minutes <> 40 or a.clock_out_at is not null then raise exception 'FAIL away %', a; end if;
  perform public.attendance_break_start('ce000000-0000-0000-0000-000000000001', 'short');
  if public.attendance_ping('ce000000-0000-0000-0000-000000000001') then raise exception 'FAIL counted a break'; end if;
  perform set_config('request.jwt.claim.sub', 'ae000000-0000-0000-0000-000000000001', true);
  if (select count(*) from public.attendance_presence) <> 1 then raise exception 'FAIL owner cannot see it'; end if;
  raise notice 'PASS a gap becomes a break only when they say so; breaks are not counted; the owner sees the same number';
end $$;
rollback;
