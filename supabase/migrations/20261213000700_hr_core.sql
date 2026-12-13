-- Team & HRMS core: employee records, shifts, real geofenced attendance,
-- leave balances, HR documents, goals and reviews.
-- An employee record outlives access: archiving keeps the record (and its
-- attendance/leave history) while the API removes the business membership.

-- ── Shifts ───────────────────────────────────────────────────────────────────
create table if not exists public.shift_templates (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  start_time time not null,
  end_time time not null,
  work_days smallint[] not null default '{0,1,2,3,4}'
    check (cardinality(work_days) between 1 and 7 and work_days <@ '{0,1,2,3,4,5,6}'::smallint[]),
  grace_minutes int not null default 10 check (grace_minutes between 0 and 240),
  created_at timestamptz not null default now()
);
create index if not exists shift_templates_business_idx on public.shift_templates (business_id);

-- ── Employees ────────────────────────────────────────────────────────────────
create table if not exists public.employees (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  employee_code text not null,
  full_name text not null check (char_length(full_name) between 1 and 120),
  email text not null check (char_length(email) between 3 and 254),
  phone text check (phone is null or char_length(phone) <= 40),
  job_title text check (job_title is null or char_length(job_title) <= 80),
  department text check (department is null or char_length(department) <= 60),
  employment_type text not null default 'full_time'
    check (employment_type in ('full_time','part_time','contract','intern')),
  start_date date,
  status text not null default 'active' check (status in ('active','archived')),
  access_role text not null default 'staff'
    check (access_role in ('admin','accountant','viewer','sales','courier','staff')),
  shift_id uuid references public.shift_templates(id) on delete set null,
  manager_user_id uuid references auth.users(id) on delete set null,
  annual_leave_days numeric(5,1) not null default 21 check (annual_leave_days >= 0),
  sick_leave_days numeric(5,1) not null default 7 check (sick_leave_days >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, employee_code)
);
create unique index if not exists employees_business_user_uidx on public.employees (business_id, user_id) where user_id is not null;
create unique index if not exists employees_business_email_uidx on public.employees (business_id, lower(email));

create or replace function public.os_employee_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtext('employee_code:' || new.business_id::text));
    select coalesce(max(nullif(regexp_replace(employee_code, '\D', '', 'g'), '')::int), 0) + 1 into n
      from public.employees where business_id = new.business_id;
    new.employee_code := 'EMP-' || lpad(n::text, 3, '0');
    new.email := lower(trim(new.email));
  else
    new.employee_code := old.employee_code;
    new.business_id := old.business_id;
  end if;
  if new.shift_id is not null and not public.os_same_business('public.shift_templates', new.shift_id, new.business_id) then
    raise exception 'That shift belongs to another business.' using errcode = 'P0001', hint = 'cross_business_reference';
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists employee_stamp on public.employees;
create trigger employee_stamp before insert or update on public.employees
  for each row execute function public.os_employee_stamp();

-- Existing team members (not the owner) become employee records.
insert into public.employees (business_id, user_id, employee_code, full_name, email, job_title, access_role)
select m.business_id, m.user_id, 'pending',
       coalesce(nullif(m.display_name, ''), split_part(u.email, '@', 1)), u.email, m.job_title,
       case when m.role::text in ('admin','accountant','viewer','sales','courier','staff') then m.role::text else 'staff' end
  from public.business_members m
  join auth.users u on u.id = m.user_id
 where m.role::text <> 'owner'
   and not exists (select 1 from public.employees e where e.business_id = m.business_id and e.user_id = m.user_id)
 order by m.created_at;

-- ── Attendance: geofence is enforced, lateness is stamped ────────────────────
alter table public.attendance add column if not exists distance_m int;
alter table public.attendance add column if not exists late_minutes int not null default 0;

create or replace function public.os_attendance_stamp()
returns trigger language plpgsql set search_path = public as $$
declare b record; d double precision; s record; local_now timestamp; diff int;
begin
  if tg_op = 'UPDATE' then
    if not public.has_business_role(new.business_id, array['owner','admin']) then
      if new.clock_in_at <> old.clock_in_at or new.work_date <> old.work_date or new.user_id <> old.user_id
         or new.business_id <> old.business_id or new.lat is distinct from old.lat or new.lng is distinct from old.lng
         or new.late_minutes <> old.late_minutes or new.distance_m is distinct from old.distance_m then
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

  select geofence_lat, geofence_lng, coalesce(geofence_radius_m, 150) as r into b
    from public.businesses where id = new.business_id;
  if b.geofence_lat is null then
    new.within_geofence := null; new.distance_m := null;
  else
    if new.lat is null or new.lng is null then
      raise exception 'Your location is needed to check in at this workplace.' using errcode = 'P0001', hint = 'location_required';
    end if;
    d := 6371000 * 2 * asin(sqrt(
           power(sin(radians(new.lat - b.geofence_lat) / 2), 2)
         + cos(radians(b.geofence_lat)) * cos(radians(new.lat)) * power(sin(radians(new.lng - b.geofence_lng) / 2), 2)));
    new.distance_m := round(d);
    if d > b.r then
      raise exception 'You are % m from the workplace (allowed: % m).', round(d), b.r
        using errcode = 'P0001', hint = 'outside_geofence';
    end if;
    new.within_geofence := true;
  end if;

  select st.start_time, st.work_days, st.grace_minutes into s
    from public.employees e join public.shift_templates st on st.id = e.shift_id
   where e.business_id = new.business_id and e.user_id = new.user_id;
  local_now := now() at time zone 'Africa/Cairo';
  if s.start_time is not null and extract(dow from local_now)::smallint = any(s.work_days) then
    diff := floor(extract(epoch from (local_now::time - s.start_time)) / 60);
    new.late_minutes := case when diff > s.grace_minutes then diff else 0 end;
  end if;
  return new;
end $$;

-- ── Leave: no overlaps, balances checked and deducted on approval ────────────
create or replace function public.os_leave_balance()
returns trigger language plpgsql security definer set search_path = public as $$
declare days numeric; bal numeric;
begin
  days := (new.end_date - new.start_date) + 1;
  if tg_op = 'INSERT' then
    if exists (select 1 from public.leave_requests l
                where l.business_id = new.business_id and l.user_id = new.user_id
                  and l.status in ('pending','approved')
                  and daterange(l.start_date, l.end_date, '[]') && daterange(new.start_date, new.end_date, '[]')) then
      raise exception 'You already have leave booked on some of these days.' using errcode = 'P0001', hint = 'leave_overlap';
    end if;
  end if;
  if new.kind not in ('annual','sick') then return new; end if;

  select case when new.kind = 'annual' then annual_leave_days else sick_leave_days end into bal
    from public.employees where business_id = new.business_id and user_id = new.user_id;

  if tg_op = 'INSERT' then
    if bal is not null and bal < days then
      raise exception 'Not enough % leave: % day(s) left, % requested.', new.kind, bal, days
        using errcode = 'P0001', hint = 'leave_balance_insufficient';
    end if;
  elsif new.status = 'approved' and old.status = 'pending' then
    if bal is not null then
      if bal < days then
        raise exception 'Not enough % leave: % day(s) left, % requested.', new.kind, bal, days
          using errcode = 'P0001', hint = 'leave_balance_insufficient';
      end if;
      update public.employees
         set annual_leave_days = annual_leave_days - case when new.kind = 'annual' then days else 0 end,
             sick_leave_days   = sick_leave_days   - case when new.kind = 'sick'   then days else 0 end
       where business_id = new.business_id and user_id = new.user_id;
    end if;
  elsif new.status = 'cancelled' and old.status = 'approved' then
    update public.employees
       set annual_leave_days = annual_leave_days + case when new.kind = 'annual' then days else 0 end,
           sick_leave_days   = sick_leave_days   + case when new.kind = 'sick'   then days else 0 end
     where business_id = new.business_id and user_id = new.user_id;
  end if;
  return new;
end $$;
drop trigger if exists leave_balance on public.leave_requests;
create trigger leave_balance before insert or update on public.leave_requests
  for each row execute function public.os_leave_balance();

-- ── HR documents (files live in the private hr-documents bucket) ─────────────
create table if not exists public.hr_documents (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 120),
  category text not null default 'contract' check (category in ('contract','id','certificate','other')),
  storage_path text not null,
  expires_on date,
  uploaded_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  check (storage_path like business_id::text || '/%')
);
create index if not exists hr_documents_employee_idx on public.hr_documents (employee_id);

-- ── Goals and reviews ────────────────────────────────────────────────────────
create table if not exists public.employee_goals (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 160),
  description text check (description is null or char_length(description) <= 2000),
  due_date date,
  progress int not null default 0 check (progress between 0 and 100),
  status text not null default 'active' check (status in ('active','done','cancelled')),
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists employee_goals_employee_idx on public.employee_goals (employee_id);

create table if not exists public.performance_reviews (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  period text not null check (char_length(period) between 1 and 40),
  rating smallint not null check (rating between 1 and 5),
  strengths text check (strengths is null or char_length(strengths) <= 2000),
  improvements text check (improvements is null or char_length(improvements) <= 2000),
  reviewer_id uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists performance_reviews_employee_idx on public.performance_reviews (employee_id);

-- Same-business references for child rows.
create or replace function public.os_hr_child_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not public.os_same_business('public.employees', new.employee_id, new.business_id) then
    raise exception 'That employee belongs to another business.' using errcode = 'P0001', hint = 'cross_business_reference';
  end if;
  if tg_table_name = 'employee_goals' then
    new.updated_at := now();
    if new.progress = 100 and new.status = 'active' then new.status := 'done'; end if;
  end if;
  return new;
end $$;
drop trigger if exists hr_documents_guard on public.hr_documents;
create trigger hr_documents_guard before insert or update on public.hr_documents for each row execute function public.os_hr_child_guard();
drop trigger if exists employee_goals_guard on public.employee_goals;
create trigger employee_goals_guard before insert or update on public.employee_goals for each row execute function public.os_hr_child_guard();
drop trigger if exists performance_reviews_guard on public.performance_reviews;
create trigger performance_reviews_guard before insert or update on public.performance_reviews for each row execute function public.os_hr_child_guard();

-- An employee may move their own goal's progress (nothing else).
create or replace function public.hr_goal_progress(p_goal_id uuid, p_progress int)
returns public.employee_goals language plpgsql security definer set search_path = public as $$
declare g public.employee_goals;
begin
  if p_progress is null or p_progress < 0 or p_progress > 100 then
    raise exception 'Progress must be between 0 and 100.' using errcode = 'P0001', hint = 'invalid_progress';
  end if;
  select * into g from public.employee_goals where id = p_goal_id;
  if g.id is null or not (
       public.has_business_role(g.business_id, array['owner','admin'])
       or exists (select 1 from public.employees e where e.id = g.employee_id and e.user_id = auth.uid())) then
    raise exception 'Goal not found.' using errcode = 'P0001', hint = 'not_found';
  end if;
  update public.employee_goals set progress = p_progress,
         status = case when p_progress = 100 then 'done' when status = 'done' then 'active' else status end
   where id = p_goal_id returning * into g;
  return g;
end $$;
revoke all on function public.hr_goal_progress(uuid, int) from public, anon;
grant execute on function public.hr_goal_progress(uuid, int) to authenticated, service_role;

-- ── RLS ──────────────────────────────────────────────────────────────────────
alter table public.shift_templates enable row level security;
alter table public.employees enable row level security;
alter table public.hr_documents enable row level security;
alter table public.employee_goals enable row level security;
alter table public.performance_reviews enable row level security;

drop policy if exists shift_templates_read on public.shift_templates;
create policy shift_templates_read on public.shift_templates for select using (public.is_business_member(business_id));
drop policy if exists shift_templates_write on public.shift_templates;
create policy shift_templates_write on public.shift_templates for all
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

-- Managers see everyone; employees see their own record only.
do $$
declare t text;
begin
  foreach t in array array['employees','hr_documents','employee_goals','performance_reviews'] loop
    execute format('drop policy if exists %1$s_manage on public.%1$s', t);
    execute format('create policy %1$s_manage on public.%1$s for all using (public.has_business_role(business_id, array[''owner'',''admin''])) with check (public.has_business_role(business_id, array[''owner'',''admin'']))', t);
  end loop;
end $$;
drop policy if exists employees_self_read on public.employees;
create policy employees_self_read on public.employees for select using (user_id = auth.uid());
drop policy if exists hr_documents_self_read on public.hr_documents;
create policy hr_documents_self_read on public.hr_documents for select using (
  exists (select 1 from public.employees e where e.id = employee_id and e.user_id = auth.uid()));
drop policy if exists employee_goals_self_read on public.employee_goals;
create policy employee_goals_self_read on public.employee_goals for select using (
  exists (select 1 from public.employees e where e.id = employee_id and e.user_id = auth.uid()));
drop policy if exists performance_reviews_self_read on public.performance_reviews;
create policy performance_reviews_self_read on public.performance_reviews for select using (
  exists (select 1 from public.employees e where e.id = employee_id and e.user_id = auth.uid()));
