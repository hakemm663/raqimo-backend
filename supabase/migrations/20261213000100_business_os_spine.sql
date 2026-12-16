-- =============================================================================
-- Raqimo v2 — Business OS spine (docs/RAQIMO_V2_VISION.md §3)
--
-- ADDITIVE ONLY: no column/table is dropped or renamed and no existing row is
-- rewritten, so it is safe to apply to the live database. Every new table is
-- business-scoped with RLS; the database (not TypeScript) enforces who may
-- read/write and that references never cross businesses.
--
--   customers  → also leads (lifecycle_stage), one record per real person
--   deals, activities (follow-ups), projects, tasks
--   orders + order_items, stock (products.stock_qty) + stock_movements
--   deliveries (+ courier GPS, customer tracking token)
--   attendance, leave_requests (team)
--   business_events (append-only event log for timeline / AI / reports)
--   new member roles: sales, courier, staff
-- =============================================================================

-- ── Roles ────────────────────────────────────────────────────────────────────
alter type public.member_role add value if not exists 'sales';
alter type public.member_role add value if not exists 'courier';
alter type public.member_role add value if not exists 'staff';

create or replace function public.has_business_role(p_business_id uuid, p_roles text[])
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.business_members m
    where m.business_id = p_business_id and m.user_id = auth.uid() and m.role::text = any(p_roles)
  );
$$;
revoke all on function public.has_business_role(uuid, text[]) from public, anon;
grant execute on function public.has_business_role(uuid, text[]) to authenticated, service_role;

-- Referenced row must belong to the same business (raised as P0001/cross_business_reference).
create or replace function public.os_same_business(p_table regclass, p_id uuid, p_business_id uuid)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare ok boolean;
begin
  if p_id is null then return true; end if;
  execute format('select exists (select 1 from %s where id = $1 and business_id = $2)', p_table)
    into ok using p_id, p_business_id;
  return ok;
end $$;
revoke all on function public.os_same_business(regclass, uuid, uuid) from public, anon, authenticated;

create or replace function public.os_reject_cross_business(p_what text)
returns void language plpgsql as $$
begin
  raise exception 'Linked % belongs to another business', p_what using errcode = 'P0001', hint = 'cross_business_reference';
end $$;

-- ── Business profile: type, modules, geofence ───────────────────────────────
alter table public.businesses add column if not exists business_type text;
alter table public.businesses add column if not exists enabled_modules text[] not null default '{}';
alter table public.businesses add column if not exists geofence_lat double precision;
alter table public.businesses add column if not exists geofence_lng double precision;
alter table public.businesses add column if not exists geofence_radius_m integer default 150;

-- ── Contacts = customers + leads ────────────────────────────────────────────
alter table public.customers add column if not exists lifecycle_stage text not null default 'customer';
alter table public.customers add column if not exists source text;
alter table public.customers add column if not exists company text;
alter table public.customers add column if not exists owner_user_id uuid references auth.users(id) on delete set null;
alter table public.customers add column if not exists tags text[] not null default '{}';
alter table public.customers add column if not exists updated_at timestamptz default now();
do $$ begin
  alter table public.customers add constraint customers_lifecycle_stage_chk
    check (lifecycle_stage in ('lead','prospect','customer','inactive'));
exception when duplicate_object then null; end $$;
create index if not exists customers_stage_idx on public.customers (business_id, lifecycle_stage);

-- Sales members may create and update contacts (owner/admin/accountant already can).
drop policy if exists customers_sales_write on public.customers;
create policy customers_sales_write on public.customers
  for insert with check (public.has_business_role(business_id, array['sales']));
drop policy if exists customers_sales_update on public.customers;
create policy customers_sales_update on public.customers
  for update using (public.has_business_role(business_id, array['sales']))
  with check (public.has_business_role(business_id, array['sales']));

-- ── Deals ────────────────────────────────────────────────────────────────────
create table if not exists public.deals (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete set null,
  title text not null check (length(trim(title)) between 1 and 200),
  value numeric not null default 0 check (value >= 0),
  currency_code text not null default 'EGP',
  stage text not null default 'new' check (stage in ('new','qualified','proposal','negotiation','won','lost')),
  probability int not null default 10 check (probability between 0 and 100),
  expected_close date,
  source text,
  owner_user_id uuid references auth.users(id) on delete set null,
  invoice_id uuid references public.invoices(id) on delete set null,
  lost_reason text,
  won_at timestamptz,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists deals_business_stage_idx on public.deals (business_id, stage);

-- ── Activities / follow-ups ─────────────────────────────────────────────────
create table if not exists public.activities (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete cascade,
  deal_id uuid references public.deals(id) on delete cascade,
  kind text not null default 'follow_up' check (kind in ('call','meeting','note','email','whatsapp','follow_up')),
  title text not null check (length(trim(title)) between 1 and 200),
  body text,
  due_at timestamptz,
  done_at timestamptz,
  assignee_user_id uuid references auth.users(id) on delete set null,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists activities_due_idx on public.activities (business_id, done_at, due_at);

-- ── Projects + tasks ────────────────────────────────────────────────────────
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete set null,
  deal_id uuid references public.deals(id) on delete set null,
  name text not null check (length(trim(name)) between 1 and 200),
  status text not null default 'active' check (status in ('planning','active','on_hold','done','cancelled')),
  budget numeric check (budget >= 0),
  start_date date,
  due_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.tasks (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  deal_id uuid references public.deals(id) on delete set null,
  customer_id uuid references public.customers(id) on delete set null,
  title text not null check (length(trim(title)) between 1 and 300),
  description text,
  status text not null default 'todo' check (status in ('backlog','todo','in_progress','review','blocked','done')),
  priority text not null default 'medium' check (priority in ('low','medium','high','urgent')),
  assignee_user_id uuid references auth.users(id) on delete set null,
  due_date date,
  position int not null default 0,
  completed_at timestamptz,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists tasks_board_idx on public.tasks (business_id, status, position);
create index if not exists tasks_assignee_idx on public.tasks (assignee_user_id, status);

-- ── Orders + stock ──────────────────────────────────────────────────────────
alter table public.products add column if not exists track_stock boolean not null default false;
alter table public.products add column if not exists stock_qty numeric not null default 0;
alter table public.products add column if not exists low_stock_threshold numeric;
alter table public.products add column if not exists sku text;

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete set null,
  deal_id uuid references public.deals(id) on delete set null,
  invoice_id uuid references public.invoices(id) on delete set null,
  order_number text,
  channel text not null default 'manual' check (channel in ('manual','pos','online','social','whatsapp')),
  status text not null default 'confirmed' check (status in ('draft','confirmed','fulfilling','ready','dispatched','delivered','cancelled')),
  currency_code text not null default 'EGP',
  total numeric not null default 0 check (total >= 0),
  notes text,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists orders_number_uq on public.orders (business_id, order_number);

create table if not exists public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  description text not null,
  quantity numeric not null default 1 check (quantity > 0),
  unit_price numeric not null default 0 check (unit_price >= 0),
  line_total numeric generated always as (round(quantity * unit_price, 2)) stored
);

-- Order number ORD-YYYY-0001 per business; order total = sum(items).
create or replace function public.os_assign_order_number()
returns trigger language plpgsql security definer set search_path = public as $$
declare y text := to_char(public.business_today(), 'YYYY'); n int;
begin
  if new.order_number is null then
    select coalesce(max(substring(order_number from '\d+$')::int), 0) + 1 into n
      from public.orders where business_id = new.business_id and order_number like 'ORD-' || y || '-%';
    new.order_number := 'ORD-' || y || '-' || lpad(n::text, 4, '0');
  end if;
  return new;
end $$;

create or replace function public.os_order_items_recalc()
returns trigger language plpgsql security definer set search_path = public as $$
declare oid uuid := coalesce(new.order_id, old.order_id);
begin
  update public.orders set total = coalesce((select sum(line_total) from public.order_items where order_id = oid), 0),
    updated_at = now() where id = oid;
  return null;
end $$;

create table if not exists public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  qty_change numeric not null check (qty_change <> 0),
  reason text not null default 'adjustment' check (reason in ('purchase','sale','adjustment','return','order_reserve','order_release')),
  order_id uuid references public.orders(id) on delete set null,
  note text,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create or replace function public.os_apply_stock_movement()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.products set stock_qty = stock_qty + new.qty_change, track_stock = true
    where id = new.product_id and business_id = new.business_id;
  return new;
end $$;

-- ── Deliveries ──────────────────────────────────────────────────────────────
create table if not exists public.deliveries (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  order_id uuid references public.orders(id) on delete set null,
  customer_id uuid references public.customers(id) on delete set null,
  courier_user_id uuid references auth.users(id) on delete set null,
  status text not null default 'pending' check (status in ('pending','assigned','picked_up','in_transit','delivered','failed','cancelled')),
  address text,
  city text,
  dest_lat double precision,
  dest_lng double precision,
  last_lat double precision,
  last_lng double precision,
  last_seen_at timestamptz,
  eta_minutes int check (eta_minutes >= 0),
  proof_note text,
  failure_reason text,
  delivered_at timestamptz,
  tracking_token text not null default replace(gen_random_uuid()::text, '-', '') unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists deliveries_courier_idx on public.deliveries (courier_user_id, status);

-- ── Team: attendance + leave ────────────────────────────────────────────────
create table if not exists public.attendance (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  work_date date not null default public.business_today(),
  clock_in_at timestamptz not null default now(),
  clock_out_at timestamptz,
  lat double precision,
  lng double precision,
  within_geofence boolean,
  created_at timestamptz not null default now(),
  unique (business_id, user_id, work_date)
);

create table if not exists public.leave_requests (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind text not null default 'annual' check (kind in ('annual','sick','unpaid','other')),
  start_date date not null,
  end_date date not null,
  reason text,
  status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  check (end_date >= start_date)
);

-- ── Links from money to the rest of the business ───────────────────────────
alter table public.invoices add column if not exists deal_id uuid references public.deals(id) on delete set null;
alter table public.invoices add column if not exists order_id uuid references public.orders(id) on delete set null;
alter table public.expenses add column if not exists deal_id uuid references public.deals(id) on delete set null;
alter table public.expenses add column if not exists project_id uuid references public.projects(id) on delete set null;
alter table public.expenses add column if not exists employee_user_id uuid references auth.users(id) on delete set null;

-- ── Event log ───────────────────────────────────────────────────────────────
create table if not exists public.business_events (
  id bigint generated always as identity primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  entity_type text not null,
  entity_id uuid,
  kind text not null,
  actor_user_id uuid default auth.uid(),
  data jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists business_events_feed_idx on public.business_events (business_id, created_at desc);
create index if not exists business_events_entity_idx on public.business_events (entity_type, entity_id);

create or replace function public.os_log_status_event()
returns trigger language plpgsql security definer set search_path = public as $$
declare col text := tg_argv[0]; oldv text; newv text;
begin
  newv := to_jsonb(new) ->> col;
  if tg_op = 'UPDATE' then oldv := to_jsonb(old) ->> col; end if;
  if tg_op = 'INSERT' or newv is distinct from oldv then
    insert into public.business_events (business_id, entity_type, entity_id, kind, data)
    values (new.business_id, tg_table_name, new.id,
            case when tg_op = 'INSERT' then 'created' else col || '_changed' end,
            jsonb_build_object('from', oldv, 'to', newv));
  end if;
  return new;
end $$;

-- ── Same-business guards ────────────────────────────────────────────────────
create or replace function public.os_refs_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare j jsonb := to_jsonb(new); pair text[]; refs text[][] := array[
  ['customer_id','public.customers'], ['deal_id','public.deals'], ['project_id','public.projects'],
  ['order_id','public.orders'], ['invoice_id','public.invoices'], ['product_id','public.products']];
begin
  foreach pair slice 1 in array refs loop
    if j ? pair[1] and not public.os_same_business(pair[2]::regclass, (j ->> pair[1])::uuid, new.business_id) then
      perform public.os_reject_cross_business(replace(pair[1], '_id', ''));
    end if;
  end loop;
  -- People assigned to work must be members of this business.
  foreach pair slice 1 in array array[['owner_user_id','x'],['assignee_user_id','x'],['courier_user_id','x']] loop
    if j ? pair[1] and (j ->> pair[1]) is not null and not exists (
      select 1 from public.business_members m where m.business_id = new.business_id and m.user_id = (j ->> pair[1])::uuid) then
      raise exception 'Assigned person is not on this team' using errcode = 'P0001', hint = 'assignee_not_member';
    end if;
  end loop;
  return new;
end $$;

-- Deals: won_at bookkeeping. Tasks: completed_at bookkeeping.
create or replace function public.os_deal_bookkeeping()
returns trigger language plpgsql as $$
begin
  if new.stage = 'won' and (tg_op = 'INSERT' or old.stage is distinct from 'won') then new.won_at := now(); new.probability := 100; end if;
  if new.stage = 'lost' then new.probability := 0; end if;
  if new.stage not in ('won') then new.won_at := null; end if;
  return new;
end $$;

create or replace function public.os_task_bookkeeping()
returns trigger language plpgsql as $$
begin
  if new.status = 'done' and new.completed_at is null then new.completed_at := now(); end if;
  if new.status <> 'done' then new.completed_at := null; end if;
  return new;
end $$;

-- ── Triggers + RLS for every new table ──────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['deals','activities','projects','tasks','orders','order_items','stock_movements','deliveries','attendance','leave_requests','business_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists %I on public.%I', t || '_refs_guard', t);
    if t not in ('attendance','leave_requests','business_events') then
      execute format('create trigger %I before insert or update on public.%I for each row execute function public.os_refs_guard()', t || '_refs_guard', t);
    end if;
    if t in ('deals','activities','projects','tasks','orders','deliveries') then
      execute format('drop trigger if exists %I on public.%I', t || '_touch', t);
      execute format('create trigger %I before update on public.%I for each row execute function public.touch_updated_at()', t || '_touch', t);
    end if;
  end loop;
end $$;

drop trigger if exists deals_bookkeeping on public.deals;
create trigger deals_bookkeeping before insert or update on public.deals for each row execute function public.os_deal_bookkeeping();
drop trigger if exists tasks_bookkeeping on public.tasks;
create trigger tasks_bookkeeping before insert or update on public.tasks for each row execute function public.os_task_bookkeeping();
drop trigger if exists orders_number on public.orders;
create trigger orders_number before insert on public.orders for each row execute function public.os_assign_order_number();
drop trigger if exists order_items_recalc on public.order_items;
create trigger order_items_recalc after insert or update or delete on public.order_items for each row execute function public.os_order_items_recalc();
drop trigger if exists stock_movements_apply on public.stock_movements;
create trigger stock_movements_apply after insert on public.stock_movements for each row execute function public.os_apply_stock_movement();
drop trigger if exists deals_event on public.deals;
create trigger deals_event after insert or update on public.deals for each row execute function public.os_log_status_event('stage');
drop trigger if exists orders_event on public.orders;
create trigger orders_event after insert or update on public.orders for each row execute function public.os_log_status_event('status');
drop trigger if exists deliveries_event on public.deliveries;
create trigger deliveries_event after insert or update on public.deliveries for each row execute function public.os_log_status_event('status');
drop trigger if exists tasks_event on public.tasks;
create trigger tasks_event after insert or update on public.tasks for each row execute function public.os_log_status_event('status');

-- Policies. Read = any member (couriers/staff: only their own work, below).
-- Write = the roles whose job it is. Owner/admin can always do everything.
do $$
declare spec text[]; specs text[][] := array[
  -- table, writer roles
  ['deals',          'owner,admin,sales'],
  ['activities',     'owner,admin,sales'],
  ['projects',       'owner,admin'],
  ['orders',         'owner,admin,sales,staff'],
  ['order_items',    'owner,admin,sales,staff'],
  ['stock_movements','owner,admin,staff']];
begin
  foreach spec slice 1 in array specs loop
    execute format('drop policy if exists %I on public.%I', spec[1] || '_read', spec[1]);
    execute format('create policy %I on public.%I for select using (public.has_business_role(business_id, array[''owner'',''admin'',''accountant'',''viewer'',''sales'',''staff'']))', spec[1] || '_read', spec[1]);
    execute format('drop policy if exists %I on public.%I', spec[1] || '_write', spec[1]);
    execute format('create policy %I on public.%I for all using (public.has_business_role(business_id, string_to_array(%L, '',''))) with check (public.has_business_role(business_id, string_to_array(%L, '','')))',
                   spec[1] || '_write', spec[1], spec[2], spec[2]);
  end loop;
end $$;

-- Tasks: managers manage all; anyone on the team sees/updates tasks assigned to them
-- and may create tasks for themselves.
drop policy if exists tasks_read on public.tasks;
create policy tasks_read on public.tasks for select using (
  public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales'])
  or assignee_user_id = auth.uid());
drop policy if exists tasks_manage on public.tasks;
create policy tasks_manage on public.tasks for all
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));
drop policy if exists tasks_own_update on public.tasks;
create policy tasks_own_update on public.tasks for update
  using (assignee_user_id = auth.uid()) with check (assignee_user_id = auth.uid());
drop policy if exists tasks_own_insert on public.tasks;
create policy tasks_own_insert on public.tasks for insert
  with check (public.is_business_member(business_id) and assignee_user_id = auth.uid());

-- Deliveries: dispatchers see/manage all; a courier sees and updates only theirs.
drop policy if exists deliveries_read on public.deliveries;
create policy deliveries_read on public.deliveries for select using (
  public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales','staff'])
  or courier_user_id = auth.uid());
drop policy if exists deliveries_manage on public.deliveries;
create policy deliveries_manage on public.deliveries for all
  using (public.has_business_role(business_id, array['owner','admin','sales','staff']))
  with check (public.has_business_role(business_id, array['owner','admin','sales','staff']));
drop policy if exists deliveries_courier_update on public.deliveries;
create policy deliveries_courier_update on public.deliveries for update
  using (courier_user_id = auth.uid()) with check (courier_user_id = auth.uid());

-- Attendance + leave: each person their own; owner/admin see and decide all.
drop policy if exists attendance_read on public.attendance;
create policy attendance_read on public.attendance for select using (
  user_id = auth.uid() or public.has_business_role(business_id, array['owner','admin']));
drop policy if exists attendance_own on public.attendance;
create policy attendance_own on public.attendance for insert
  with check (user_id = auth.uid() and public.is_business_member(business_id));
drop policy if exists attendance_own_update on public.attendance;
create policy attendance_own_update on public.attendance for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists leave_read on public.leave_requests;
create policy leave_read on public.leave_requests for select using (
  user_id = auth.uid() or public.has_business_role(business_id, array['owner','admin']));
drop policy if exists leave_own_insert on public.leave_requests;
create policy leave_own_insert on public.leave_requests for insert
  with check (user_id = auth.uid() and status = 'pending' and public.is_business_member(business_id));
drop policy if exists leave_decide on public.leave_requests;
create policy leave_decide on public.leave_requests for update
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));
drop policy if exists leave_own_cancel on public.leave_requests;
create policy leave_own_cancel on public.leave_requests for update
  using (user_id = auth.uid() and status = 'pending') with check (user_id = auth.uid() and status in ('pending','cancelled'));

-- Events: members read; rows are written by triggers (security definer) or by
-- members as themselves. Never updated or deleted.
drop policy if exists business_events_read on public.business_events;
create policy business_events_read on public.business_events for select using (public.is_business_member(business_id));
drop policy if exists business_events_insert on public.business_events;
create policy business_events_insert on public.business_events for insert
  with check (public.is_business_member(business_id) and actor_user_id = auth.uid());

-- Customer-facing delivery tracking (called by the backend with the service role).
create or replace function public.public_delivery_status(p_token text)
returns table (status text, eta_minutes int, last_lat double precision, last_lng double precision,
               last_seen_at timestamptz, delivered_at timestamptz, business_name text)
language sql stable security definer set search_path = public as $$
  select d.status, d.eta_minutes,
         case when d.status in ('picked_up','in_transit') then d.last_lat end,
         case when d.status in ('picked_up','in_transit') then d.last_lng end,
         d.last_seen_at, d.delivered_at, coalesce(b.business_name, b.name)
  from public.deliveries d join public.businesses b on b.id = d.business_id
  where d.tracking_token = p_token and length(p_token) >= 24;
$$;
revoke all on function public.public_delivery_status(text) from public, anon, authenticated;
grant execute on function public.public_delivery_status(text) to service_role;

grant select, insert, update, delete on public.deals, public.activities, public.projects, public.tasks,
  public.orders, public.order_items, public.stock_movements, public.deliveries, public.attendance,
  public.leave_requests to authenticated;
grant select, insert on public.business_events to authenticated;
