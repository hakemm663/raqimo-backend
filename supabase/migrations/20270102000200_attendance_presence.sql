-- A remote day: how long the person was active in Raqimo, and what to do with a gap.
--
-- Presence never changes worked time by itself, because someone away from Raqimo may be
-- working elsewhere. They are asked, and only their answer turns a gap into a break.
-- Minutes are counted by the database clock; clients can read them but not write them.
create table if not exists public.attendance_presence (
  attendance_id uuid primary key references public.attendance(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  active_minutes int not null default 0,
  last_seen_at timestamptz not null default now()
);
create index if not exists attendance_presence_business_idx on public.attendance_presence (business_id);
alter table public.attendance_presence enable row level security;
revoke all on public.attendance_presence from anon, authenticated;
grant select on public.attendance_presence to authenticated;
grant all on public.attendance_presence to service_role;
drop policy if exists attendance_presence_read on public.attendance_presence;
create policy attendance_presence_read on public.attendance_presence for select using (
  user_id = auth.uid() or public.has_business_role(business_id, array['owner','admin']));

-- Once a minute while the person is active. On-site days and breaks are not counted.
create or replace function public.attendance_ping(p_business_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare a public.attendance;
begin
  a := public.os_open_attendance(p_business_id);
  if a.id is null or a.work_mode = 'onsite'
     or exists (select 1 from public.attendance_breaks where attendance_id = a.id and ended_at is null) then return false; end if;
  insert into public.attendance_presence as p (attendance_id, business_id, user_id) values (a.id, a.business_id, a.user_id)
  on conflict (attendance_id) do update
     set active_minutes = p.active_minutes + case when now() - p.last_seen_at >= interval '50 seconds' then 1 else 0 end,
         last_seen_at = case when now() - p.last_seen_at >= interval '50 seconds' then now() else p.last_seen_at end;
  return true;
end $$;

-- "I was on a break": the gap since they were last active becomes one.
create or replace function public.attendance_log_away(p_business_id uuid, p_kind text)
returns public.attendance language plpgsql security definer set search_path = public as $$
declare a public.attendance; since timestamptz;
begin
  if p_kind is null or p_kind not in ('lunch','prayer','short','other') then
    raise exception 'Choose the kind of break.' using errcode = 'P0001', hint = 'break_kind_invalid';
  end if;
  a := public.os_open_attendance(p_business_id);
  if a.id is null then raise exception 'Check in first.' using errcode = 'P0001', hint = 'not_on_shift'; end if;
  select greatest(p.last_seen_at, a.clock_in_at, (select max(coalesce(b.ended_at, now())) from public.attendance_breaks b where b.attendance_id = a.id))
    into since from public.attendance_presence p where p.attendance_id = a.id for update;
  if since is null or now() - since < interval '5 minutes' then
    raise exception 'There is no time away to record.' using errcode = 'P0001', hint = 'nothing_away';
  end if;
  insert into public.attendance_breaks (attendance_id, business_id, user_id, kind, started_at, ended_at)
  values (a.id, a.business_id, a.user_id, p_kind, since, now());
  update public.attendance_presence set last_seen_at = now() where attendance_id = a.id;
  select * into a from public.attendance where id = a.id;
  return a;
end $$;

revoke all on function public.attendance_ping(uuid) from public, anon;
revoke all on function public.attendance_log_away(uuid, text) from public, anon;
grant execute on function public.attendance_ping(uuid) to authenticated;
grant execute on function public.attendance_log_away(uuid, text) to authenticated;
