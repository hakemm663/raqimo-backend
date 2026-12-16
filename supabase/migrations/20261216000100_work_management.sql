-- Raqimo Phase A — Workspace & Tasks on real tables.
-- Problem: projects, tasks, milestones and comments lived as JSON blobs in
-- workspace_collections (no per-row RLS, last-write-wins, invisible to AI,
-- mobile and reports). This moves them to tables the whole team, the agent and
-- the database rules share:
--   tasks              + parent_task_id, start_date, estimate/actual minutes, tags, company, cancelled/none
--   projects           + description, owner, color, board_template, priority, tags, company, archived
--   project_members    who works on a project
--   project_milestones dated checkpoints
--   task_dependencies  "blocked by" (no cycles) and "related to"
--   task_comments      threaded, @mentions notify
--   task_attachments   private bucket task-files, signed URLs (hr-documents pattern)
--   RPCs               work_move_task, work_overview, work_calendar, work_timeline,
--                      work_workload, work_import_workspace
-- Rule violations raise P0001 + hint (see dbError()).

-- ── Silent mode for bulk imports (no notification storm) ─────────────────────
create or replace function public.os_notify(p_user uuid, p_business uuid, p_type text,
  p_title_en text, p_title_ar text, p_body_en text, p_body_ar text, p_data jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_user = auth.uid() then return; end if;
  if coalesce(current_setting('raqimo.silent', true), '') = 'on' then return; end if;
  if not exists (select 1 from public.business_members where business_id = p_business and user_id = p_user) then return; end if;
  insert into public.notifications (user_id, business_id, type, title_en, title_ar, body_en, body_ar, data)
  values (p_user, p_business, p_type, left(p_title_en, 120), left(p_title_ar, 120), left(p_body_en, 400), left(p_body_ar, 400),
          coalesce(p_data, '{}'::jsonb) || jsonb_build_object('type', p_type));
end $$;
revoke all on function public.os_notify(uuid, uuid, text, text, text, text, text, jsonb) from public, anon, authenticated;

-- New notification types: mentions and comments on your task.
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('invoice_viewed', 'payment_received', 'overdue_alert', 'installment_due', 'subscription_activated',
                  'account_health', 'invoice_created', 'overdue_digest', 'general',
                  'order_new', 'order_cancelled', 'delivery_assigned', 'delivery_delivered', 'delivery_failed',
                  'deliveries_stuck', 'task_assigned', 'task_done', 'tasks_due', 'deal_won', 'followup_assigned',
                  'followups_due', 'leave_requested', 'leave_approved', 'leave_rejected', 'leave_pending', 'stock_low',
                  'team_joined', 'task_mention', 'task_comment'));

create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low',
                                  'task_mention','task_comment')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

-- ── Tasks: new fields ────────────────────────────────────────────────────────
alter table public.tasks add column if not exists parent_task_id uuid references public.tasks(id) on delete cascade;
alter table public.tasks add column if not exists company_id uuid references public.companies(id) on delete set null;
alter table public.tasks add column if not exists start_date date;
alter table public.tasks add column if not exists estimate_minutes int;
alter table public.tasks add column if not exists actual_minutes int not null default 0;
alter table public.tasks add column if not exists tags text[] not null default '{}';
alter table public.tasks add column if not exists import_ref text;

alter table public.tasks drop constraint if exists tasks_status_check;
alter table public.tasks add constraint tasks_status_check
  check (status in ('backlog','todo','in_progress','review','blocked','done','cancelled'));
alter table public.tasks drop constraint if exists tasks_priority_check;
alter table public.tasks add constraint tasks_priority_check
  check (priority in ('none','low','medium','high','urgent'));
do $$ begin
  alter table public.tasks add constraint tasks_dates_chk check (start_date is null or due_date is null or start_date <= due_date);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.tasks add constraint tasks_minutes_chk
    check ((estimate_minutes is null or estimate_minutes between 0 and 100000) and actual_minutes between 0 and 1000000);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.tasks add constraint tasks_tags_chk check (cardinality(tags) <= 20);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.tasks add constraint tasks_not_own_parent check (parent_task_id is null or parent_task_id <> id);
exception when duplicate_object then null; end $$;
create index if not exists tasks_parent_idx on public.tasks (parent_task_id) where parent_task_id is not null;
create index if not exists tasks_due_idx on public.tasks (business_id, due_date) where status not in ('done','cancelled');
create index if not exists tasks_project_idx on public.tasks (project_id, status, position);
create unique index if not exists tasks_import_ref_uq on public.tasks (business_id, import_ref) where import_ref is not null;

-- ── Projects: new fields ─────────────────────────────────────────────────────
alter table public.projects add column if not exists description text;
alter table public.projects add column if not exists owner_user_id uuid references auth.users(id) on delete set null;
alter table public.projects add column if not exists company_id uuid references public.companies(id) on delete set null;
alter table public.projects add column if not exists color text not null default '#4F46E5';
alter table public.projects add column if not exists board_template text not null default 'general';
alter table public.projects add column if not exists priority text not null default 'none';
alter table public.projects add column if not exists tags text[] not null default '{}';
alter table public.projects add column if not exists import_ref text;

alter table public.projects drop constraint if exists projects_status_check;
alter table public.projects add constraint projects_status_check
  check (status in ('planning','active','on_hold','done','cancelled','archived'));
do $$ begin
  alter table public.projects add constraint projects_color_chk check (color ~ '^#[0-9A-Fa-f]{6}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.projects add constraint projects_template_chk
    check (board_template in ('general','software','marketing','client','personal'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.projects add constraint projects_priority_chk check (priority in ('none','low','medium','high','urgent'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.projects add constraint projects_dates_chk check (start_date is null or due_date is null or start_date <= due_date);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.projects add constraint projects_tags_chk check (cardinality(tags) <= 20);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.projects add constraint projects_description_chk check (description is null or length(description) <= 4000);
exception when duplicate_object then null; end $$;
create unique index if not exists projects_import_ref_uq on public.projects (business_id, import_ref) where import_ref is not null;

-- Company and parent-task links stay inside the business; a parent can't be a descendant.
create or replace function public.os_work_refs_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.company_id is not null and not public.os_same_business('public.companies', new.company_id, new.business_id) then
    perform public.os_reject_cross_business('company');
  end if;
  if tg_table_name <> 'tasks' then return new; end if;  -- (projects have no parent; fields resolve lazily)
  if new.parent_task_id is not null then
    if not public.os_same_business('public.tasks', new.parent_task_id, new.business_id) then
      perform public.os_reject_cross_business('parent_task');
    end if;
    if tg_op = 'UPDATE' and new.parent_task_id is distinct from old.parent_task_id and exists (
      with recursive up as (
        select t.id, t.parent_task_id, 1 as depth from public.tasks t where t.id = new.parent_task_id
        union all
        select t.id, t.parent_task_id, up.depth + 1 from public.tasks t join up on t.id = up.parent_task_id where up.depth < 50)
      select 1 from up where up.id = new.id) then
      raise exception 'A task cannot be inside its own subtask.' using errcode = 'P0001', hint = 'task_parent_cycle';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists tasks_work_refs_guard on public.tasks;
create trigger tasks_work_refs_guard before insert or update on public.tasks
  for each row execute function public.os_work_refs_guard();
drop trigger if exists projects_work_refs_guard on public.projects;
create trigger projects_work_refs_guard before insert or update on public.projects
  for each row execute function public.os_work_refs_guard();

-- Assignees may move their task's status/position/time; the details stay with managers
-- (start/estimate/tags/parent/company join the locked list).
create or replace function public.os_task_assignee_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.has_business_role(new.business_id, array['owner','admin']) then return new; end if;
  if new.title is distinct from old.title or new.description is distinct from old.description
     or new.assignee_user_id is distinct from old.assignee_user_id or new.due_date is distinct from old.due_date
     or new.priority is distinct from old.priority or new.project_id is distinct from old.project_id
     or new.deal_id is distinct from old.deal_id or new.customer_id is distinct from old.customer_id
     or new.company_id is distinct from old.company_id or new.parent_task_id is distinct from old.parent_task_id
     or new.start_date is distinct from old.start_date or new.estimate_minutes is distinct from old.estimate_minutes
     or new.tags is distinct from old.tags then
    if old.created_by is distinct from auth.uid() then
      raise exception 'Only a manager can change this task''s details.' using errcode = 'P0001', hint = 'task_field_locked';
    end if;
  end if;
  return new;
end $$;

-- Cancelled tasks are closed like done ones in the daily digest.
create or replace function public.os_daily_digest()
returns jsonb language plpgsql security definer set search_path = public as $$
declare r record; today date := public.business_today(); n_tasks int := 0; n_follow int := 0; n_stuck int := 0; n_leave int := 0;
begin
  for r in select business_id, assignee_user_id as uid, count(*) c, count(*) filter (where due_date < today) late
             from public.tasks where status not in ('done','cancelled') and due_date <= today and assignee_user_id is not null
            group by 1, 2 loop
    insert into public.notifications (user_id, business_id, type, title_en, title_ar, body_en, body_ar, data)
    values (r.uid, r.business_id, 'tasks_due', r.c || ' task(s) need you today', 'لديك ' || r.c || ' مهمة اليوم',
            case when r.late > 0 then r.late || ' already overdue.' else 'Plan your day in Raqimo.' end,
            case when r.late > 0 then r.late || ' متأخرة بالفعل.' else 'نظّم يومك في رقيمو.' end,
            jsonb_build_object('type', 'tasks_due', 'route', 'tasks', 'action', 'open_my_tasks'));
    n_tasks := n_tasks + 1;
  end loop;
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

-- Can the caller see this task? (managers + office roles: all; everyone else: their own — same as the tasks RLS)
create or replace function public.os_can_see_task(p_task uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.tasks t where t.id = p_task and (
      public.has_business_role(t.business_id, array['owner','admin','accountant','viewer','sales'])
      or (t.assignee_user_id = auth.uid() and public.is_business_member(t.business_id))));
$$;
-- Can the caller work on this task? (managers or its assignee — same as the tasks RLS)
create or replace function public.os_can_work_task(p_task uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.tasks t where t.id = p_task and (
      public.has_business_role(t.business_id, array['owner','admin'])
      or (t.assignee_user_id = auth.uid() and public.is_business_member(t.business_id))));
$$;
revoke all on function public.os_can_see_task(uuid), public.os_can_work_task(uuid) from public, anon;
grant execute on function public.os_can_see_task(uuid), public.os_can_work_task(uuid) to authenticated, service_role;

-- Child rows carry the business of their parent (task or project); reject mismatches.
create or replace function public.os_work_child_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare j jsonb := to_jsonb(new);
begin
  if j ? 'task_id' and not public.os_same_business('public.tasks', (j ->> 'task_id')::uuid, new.business_id) then
    perform public.os_reject_cross_business('task');
  end if;
  if j ? 'depends_on_task_id' and not public.os_same_business('public.tasks', (j ->> 'depends_on_task_id')::uuid, new.business_id) then
    perform public.os_reject_cross_business('task');
  end if;
  if j ? 'project_id' and not public.os_same_business('public.projects', (j ->> 'project_id')::uuid, new.business_id) then
    perform public.os_reject_cross_business('project');
  end if;
  if j ? 'user_id' and not exists (select 1 from public.business_members m
      where m.business_id = new.business_id and m.user_id = (j ->> 'user_id')::uuid) then
    raise exception 'That person is not on this team.' using errcode = 'P0001', hint = 'assignee_not_member';
  end if;
  return new;
end $$;

-- ── Project members ──────────────────────────────────────────────────────────
create table if not exists public.project_members (
  business_id uuid not null references public.businesses(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('lead','member')),
  added_at timestamptz not null default now(),
  primary key (project_id, user_id)
);
create index if not exists project_members_user_idx on public.project_members (business_id, user_id);

-- ── Milestones ───────────────────────────────────────────────────────────────
create table if not exists public.project_milestones (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  title text not null check (length(trim(title)) between 1 and 200),
  due_date date not null,
  status text not null default 'upcoming' check (status in ('upcoming','at_risk','completed')),
  completed_at timestamptz,
  import_ref text,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists project_milestones_due_idx on public.project_milestones (business_id, due_date);
create unique index if not exists project_milestones_import_ref_uq on public.project_milestones (business_id, import_ref) where import_ref is not null;

create or replace function public.os_milestone_bookkeeping()
returns trigger language plpgsql as $$
begin
  if new.status = 'completed' and (tg_op = 'INSERT' or old.status is distinct from 'completed') then new.completed_at := now(); end if;
  if new.status <> 'completed' then new.completed_at := null; end if;
  return new;
end $$;

-- ── Dependencies ("task_id is blocked by depends_on_task_id") ───────────────
create table if not exists public.task_dependencies (
  business_id uuid not null references public.businesses(id) on delete cascade,
  task_id uuid not null references public.tasks(id) on delete cascade,
  depends_on_task_id uuid not null references public.tasks(id) on delete cascade,
  kind text not null default 'blocks' check (kind in ('blocks','relates')),
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (task_id, depends_on_task_id),
  check (task_id <> depends_on_task_id)
);
create index if not exists task_dependencies_rev_idx on public.task_dependencies (depends_on_task_id);

create or replace function public.os_task_dependency_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.kind <> 'blocks' then return new; end if;
  -- One writer per business at a time, so two concurrent inserts can't close a loop.
  perform pg_advisory_xact_lock(hashtext('task_deps:' || new.business_id::text));
  if exists (
    with recursive chain as (
      select d.depends_on_task_id as id, 1 as depth from public.task_dependencies d
       where d.task_id = new.depends_on_task_id and d.kind = 'blocks'
      union
      select d.depends_on_task_id, c.depth + 1 from public.task_dependencies d
        join chain c on d.task_id = c.id where d.kind = 'blocks' and c.depth < 200)
    select 1 from chain where id = new.task_id) then
    raise exception 'That would make the tasks wait on each other forever.' using errcode = 'P0001', hint = 'task_dependency_cycle';
  end if;
  return new;
end $$;

-- ── Comments ─────────────────────────────────────────────────────────────────
create table if not exists public.task_comments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  task_id uuid not null references public.tasks(id) on delete cascade,
  parent_comment_id uuid references public.task_comments(id) on delete cascade,
  author_user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  body text not null check (length(trim(body)) between 1 and 4000),
  mentions uuid[] not null default '{}',
  import_ref text,
  edited_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists task_comments_task_idx on public.task_comments (task_id, created_at);
create unique index if not exists task_comments_import_ref_uq on public.task_comments (business_id, import_ref) where import_ref is not null;

-- Mentions are de-duplicated and limited to team members; edits are stamped.
create or replace function public.os_task_comment_prepare()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.mentions := coalesce(array(
    select distinct m from unnest(new.mentions) m
     where exists (select 1 from public.business_members bm where bm.business_id = new.business_id and bm.user_id = m)
     limit 20), '{}');
  if new.parent_comment_id is not null and not exists (
    select 1 from public.task_comments c where c.id = new.parent_comment_id and c.task_id = new.task_id) then
    raise exception 'You can only reply to a comment on the same task.' using errcode = 'P0001', hint = 'cross_business_reference';
  end if;
  if tg_op = 'UPDATE' then
    if new.author_user_id is distinct from old.author_user_id or new.task_id is distinct from old.task_id then
      raise exception 'Only the text of a comment can change.' using errcode = 'P0001', hint = 'comment_locked';
    end if;
    if new.body is distinct from old.body then new.edited_at := now(); end if;
  end if;
  return new;
end $$;

create or replace function public.os_notify_task_comment()
returns trigger language plpgsql security definer set search_path = public as $$
declare t record; m uuid; d jsonb;
  new_mentions uuid[] := case when tg_op = 'UPDATE' then
    array(select x from unnest(new.mentions) x where not (x = any(old.mentions))) else new.mentions end;
begin
  select id, title, assignee_user_id, created_by into t from public.tasks where id = new.task_id;
  d := jsonb_build_object('route', 'tasks', 'entity_id', new.task_id, 'comment_id', new.id, 'action', 'open_task');
  foreach m in array new_mentions loop
    perform public.os_notify(m, new.business_id, 'task_mention',
      'You were mentioned on: ' || t.title, 'تمت الإشارة إليك في: ' || t.title,
      left(new.body, 200), left(new.body, 200), d);
  end loop;
  if tg_op = 'INSERT' then
    -- The assignee (or, if none, the author) hears about new comments they weren't mentioned in.
    m := coalesce(t.assignee_user_id, t.created_by);
    if m is not null and not (m = any(new.mentions)) then
      perform public.os_notify(m, new.business_id, 'task_comment',
        'New comment on: ' || t.title, 'تعليق جديد على: ' || t.title, left(new.body, 200), left(new.body, 200), d);
    end if;
  end if;
  return new;
end $$;

-- ── Attachments (bucket task-files) ──────────────────────────────────────────
create table if not exists public.task_attachments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  task_id uuid not null references public.tasks(id) on delete cascade,
  file_name text not null check (length(trim(file_name)) between 1 and 200),
  content_type text not null,
  size_bytes bigint check (size_bytes is null or size_bytes between 0 and 26214400),
  storage_path text not null unique,
  uploaded_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  check (storage_path like business_id::text || '/' || task_id::text || '/%')
);
create index if not exists task_attachments_task_idx on public.task_attachments (task_id, created_at);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('task-files', 'task-files', false, 26214400,
        array['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain', 'text/csv',
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/zip'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- Path: <business_id>/<task_id>/<file>. Read: whoever can see the task. Write/delete: whoever can work it.
create or replace function public.can_access_task_file(object_name text, p_write boolean)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.tasks t
     where t.id = public.safe_uuid((storage.foldername(object_name))[2])
       and t.business_id = public.safe_uuid((storage.foldername(object_name))[1])
       and case when p_write then public.os_can_work_task(t.id) else public.os_can_see_task(t.id) end);
$$;
revoke all on function public.can_access_task_file(text, boolean) from public, anon;
grant execute on function public.can_access_task_file(text, boolean) to authenticated, service_role;

drop policy if exists task_files_read on storage.objects;
create policy task_files_read on storage.objects for select to authenticated
  using (bucket_id = 'task-files' and public.can_access_task_file(name, false));
drop policy if exists task_files_insert on storage.objects;
create policy task_files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'task-files' and public.can_access_task_file(name, true));
drop policy if exists task_files_delete on storage.objects;
create policy task_files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'task-files' and public.can_access_task_file(name, true));

-- ── Triggers + RLS for the new tables ────────────────────────────────────────
drop trigger if exists project_members_guard on public.project_members;
create trigger project_members_guard before insert or update on public.project_members
  for each row execute function public.os_work_child_guard();
drop trigger if exists project_milestones_guard on public.project_milestones;
create trigger project_milestones_guard before insert or update on public.project_milestones
  for each row execute function public.os_work_child_guard();
drop trigger if exists project_milestones_book on public.project_milestones;
create trigger project_milestones_book before insert or update on public.project_milestones
  for each row execute function public.os_milestone_bookkeeping();
drop trigger if exists project_milestones_touch on public.project_milestones;
create trigger project_milestones_touch before update on public.project_milestones
  for each row execute function public.touch_updated_at();
drop trigger if exists task_dependencies_guard on public.task_dependencies;
create trigger task_dependencies_guard before insert or update on public.task_dependencies
  for each row execute function public.os_work_child_guard();
drop trigger if exists task_dependencies_cycle on public.task_dependencies;
create trigger task_dependencies_cycle before insert or update on public.task_dependencies
  for each row execute function public.os_task_dependency_guard();
drop trigger if exists task_comments_guard on public.task_comments;
create trigger task_comments_guard before insert or update on public.task_comments
  for each row execute function public.os_work_child_guard();
drop trigger if exists task_comments_prepare on public.task_comments;
create trigger task_comments_prepare before insert or update on public.task_comments
  for each row execute function public.os_task_comment_prepare();
drop trigger if exists task_comments_notify on public.task_comments;
create trigger task_comments_notify after insert or update of mentions on public.task_comments
  for each row execute function public.os_notify_task_comment();
drop trigger if exists task_attachments_guard on public.task_attachments;
create trigger task_attachments_guard before insert or update on public.task_attachments
  for each row execute function public.os_work_child_guard();

alter table public.project_members enable row level security;
alter table public.project_milestones enable row level security;
alter table public.task_dependencies enable row level security;
alter table public.task_comments enable row level security;
alter table public.task_attachments enable row level security;

-- Project members + milestones: everyone who can read projects reads; managers write.
drop policy if exists project_members_read on public.project_members;
create policy project_members_read on public.project_members for select using (
  public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales','staff']) or user_id = auth.uid());
drop policy if exists project_members_write on public.project_members;
create policy project_members_write on public.project_members for all
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));
drop policy if exists project_milestones_read on public.project_milestones;
create policy project_milestones_read on public.project_milestones for select using (
  public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales','staff']));
drop policy if exists project_milestones_write on public.project_milestones;
create policy project_milestones_write on public.project_milestones for all
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

-- Dependencies: visible with the task; changed by whoever can work the blocked task.
drop policy if exists task_dependencies_read on public.task_dependencies;
create policy task_dependencies_read on public.task_dependencies for select using (public.os_can_see_task(task_id));
drop policy if exists task_dependencies_insert on public.task_dependencies;
create policy task_dependencies_insert on public.task_dependencies for insert
  with check (public.os_can_work_task(task_id) and public.os_can_see_task(depends_on_task_id));
drop policy if exists task_dependencies_delete on public.task_dependencies;
create policy task_dependencies_delete on public.task_dependencies for delete using (public.os_can_work_task(task_id));

-- Comments: anyone who can see the task reads and writes as themselves; authors edit; authors or managers delete.
drop policy if exists task_comments_read on public.task_comments;
create policy task_comments_read on public.task_comments for select using (public.os_can_see_task(task_id));
drop policy if exists task_comments_insert on public.task_comments;
create policy task_comments_insert on public.task_comments for insert
  with check (author_user_id = auth.uid() and public.os_can_see_task(task_id));
drop policy if exists task_comments_update on public.task_comments;
create policy task_comments_update on public.task_comments for update
  using (author_user_id = auth.uid()) with check (author_user_id = auth.uid());
drop policy if exists task_comments_delete on public.task_comments;
create policy task_comments_delete on public.task_comments for delete
  using (author_user_id = auth.uid() or public.has_business_role(business_id, array['owner','admin']));

-- Attachments: read with the task; add/remove by whoever can work it.
drop policy if exists task_attachments_read on public.task_attachments;
create policy task_attachments_read on public.task_attachments for select using (public.os_can_see_task(task_id));
drop policy if exists task_attachments_insert on public.task_attachments;
create policy task_attachments_insert on public.task_attachments for insert
  with check (uploaded_by = auth.uid() and public.os_can_work_task(task_id));
drop policy if exists task_attachments_delete on public.task_attachments;
create policy task_attachments_delete on public.task_attachments for delete
  using (uploaded_by = auth.uid() or public.has_business_role(business_id, array['owner','admin']));

grant select, insert, update, delete on public.project_members, public.project_milestones, public.task_dependencies,
  public.task_comments, public.task_attachments to authenticated;
grant all on public.project_members, public.project_milestones, public.task_dependencies,
  public.task_comments, public.task_attachments to service_role;
revoke all on public.project_members, public.project_milestones, public.task_dependencies,
  public.task_comments, public.task_attachments from anon;

-- ── Board: move a card to a column + index (positions renumbered in that column) ──
create or replace function public.work_move_task(p_task uuid, p_status text, p_index int)
returns public.tasks language plpgsql security definer set search_path = public as $$
declare t public.tasks; ids uuid[];
begin
  select * into t from public.tasks where id = p_task;
  if not found or not public.os_can_work_task(p_task) then
    raise exception 'Task not found.' using errcode = 'P0001', hint = 'not_found';
  end if;
  if p_status not in ('backlog','todo','in_progress','review','blocked','done','cancelled') then
    raise exception 'Unknown column.' using errcode = 'P0001', hint = 'invalid_status';
  end if;
  perform pg_advisory_xact_lock(hashtext('task_board:' || t.business_id::text));
  -- Status goes through RLS-equivalent rules: the guard trigger still runs on this update.
  if t.status is distinct from p_status then
    update public.tasks set status = p_status where id = p_task;
  end if;
  select array_agg(id order by position, created_at) into ids from public.tasks
   where business_id = t.business_id and project_id is not distinct from t.project_id
     and status = p_status and id <> p_task;
  ids := coalesce(ids, '{}');
  p_index := greatest(0, least(coalesce(p_index, 0), cardinality(ids)));
  ids := ids[1:p_index] || p_task || ids[p_index + 1:];
  update public.tasks x set position = s.ord - 1
    from unnest(ids) with ordinality as s(id, ord)
   where x.id = s.id and x.position is distinct from (s.ord - 1)::int;
  select * into t from public.tasks where id = p_task;
  return t;
end $$;
revoke all on function public.work_move_task(uuid, text, int) from public, anon;
grant execute on function public.work_move_task(uuid, text, int) to authenticated;

-- ── Overview (Tasks home). Invoker: RLS decides which tasks count. ────────────
create or replace function public.work_overview(p_business uuid)
returns jsonb language sql stable security invoker set search_path = public as $$
  with today as (select public.business_today() as d),
  week as (select d - ((extract(dow from d)::int + 1) % 7) as ws from today),  -- week starts Saturday
  t as (select * from public.tasks where business_id = p_business),
  opn as (select * from t where status not in ('done','cancelled'))
  select jsonb_build_object(
    'today', (select d from today),
    'weekStart', (select ws from week),
    'total', (select count(*) from t),
    'open', (select count(*) from opn),
    'overdue', (select count(*) from opn, today where due_date < d),
    'dueToday', (select count(*) from opn, today where due_date = d),
    'dueThisWeek', (select count(*) from opn, week where due_date between ws and ws + 6),
    'completedThisWeek', (select count(*) from t, week where status = 'done' and (completed_at at time zone 'Africa/Cairo')::date >= ws),
    'unassigned', (select count(*) from opn where assignee_user_id is null),
    'mine', jsonb_build_object(
      'open', (select count(*) from opn where assignee_user_id = auth.uid()),
      'overdue', (select count(*) from opn, today where assignee_user_id = auth.uid() and due_date < d),
      'dueToday', (select count(*) from opn, today where assignee_user_id = auth.uid() and due_date = d)),
    'byStatus', (select coalesce(jsonb_object_agg(status, c), '{}') from (select status, count(*) c from t group by 1) s),
    'byPriority', (select coalesce(jsonb_object_agg(priority, c), '{}') from (select priority, count(*) c from opn group by 1) s),
    'projects', jsonb_build_object(
      'active', (select count(*) from public.projects where business_id = p_business and status in ('planning','active')),
      'atRisk', (select count(*) from public.projects p, today where p.business_id = p_business and p.status in ('planning','active')
                  and (p.due_date < d or exists (select 1 from opn o where o.project_id = p.id and o.due_date < d))),
      'top', (select coalesce(jsonb_agg(x order by x->>'dueDate' nulls last), '[]') from (
                select jsonb_build_object('id', p.id, 'name', p.name, 'color', p.color, 'status', p.status, 'dueDate', p.due_date,
                  'taskCount', count(tt.id), 'doneCount', count(tt.id) filter (where tt.status = 'done'),
                  'overdueCount', count(tt.id) filter (where tt.status not in ('done','cancelled') and tt.due_date < (select d from today)),
                  'progress', case when count(tt.id) filter (where tt.status <> 'cancelled') = 0 then 0
                    else round(100.0 * count(tt.id) filter (where tt.status = 'done') / count(tt.id) filter (where tt.status <> 'cancelled'))::int end) x
                  from public.projects p left join t tt on tt.project_id = p.id
                 where p.business_id = p_business and p.status in ('planning','active')
                 group by p.id order by p.due_date nulls last limit 8) s)),
    'upcomingMilestones', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'projectId', m.project_id, 'title', m.title,
                              'dueDate', m.due_date, 'status', m.status) order by m.due_date), '[]')
                             from public.project_milestones m, today
                            where m.business_id = p_business and m.status <> 'completed' and m.due_date between d - 30 and d + 14));
$$;
revoke all on function public.work_overview(uuid) from public, anon;
grant execute on function public.work_overview(uuid) to authenticated;

-- ── Calendar: tasks, milestones, CRM follow-ups and meetings in [from, to] ─────
create or replace function public.work_calendar(p_business uuid, p_from date, p_to date, p_mine boolean default false)
returns jsonb language plpgsql stable security invoker set search_path = public as $$
begin
  if p_to < p_from or p_to - p_from > 93 then
    raise exception 'Pick a range of up to 3 months.' using errcode = 'P0001', hint = 'invalid_range';
  end if;
  return coalesce((select jsonb_agg(e order by e->>'date', e->>'kind') from (
    select jsonb_build_object('kind', 'task', 'id', t.id, 'title', t.title, 'date', t.due_date, 'startDate', t.start_date,
             'status', t.status, 'priority', t.priority, 'projectId', t.project_id, 'assigneeUserId', t.assignee_user_id,
             'overdue', t.due_date < public.business_today() and t.status not in ('done','cancelled')) e
      from public.tasks t
     where t.business_id = p_business and t.due_date between p_from and p_to
       and (not p_mine or t.assignee_user_id = auth.uid())
    union all
    select jsonb_build_object('kind', 'milestone', 'id', m.id, 'title', m.title, 'date', m.due_date,
             'status', m.status, 'projectId', m.project_id)
      from public.project_milestones m
     where m.business_id = p_business and m.due_date between p_from and p_to and not p_mine
    union all
    select jsonb_build_object('kind', case when a.kind = 'meeting' then 'meeting' else 'follow_up' end, 'id', a.id,
             'title', a.title, 'date', (a.due_at at time zone 'Africa/Cairo')::date, 'at', a.due_at,
             'status', case when a.done_at is not null then 'done' else 'open' end, 'activityKind', a.kind,
             'customerId', a.customer_id, 'dealId', a.deal_id, 'assigneeUserId', a.assignee_user_id)
      from public.activities a
     where a.business_id = p_business and a.due_at is not null
       and (a.due_at at time zone 'Africa/Cairo')::date between p_from and p_to
       and (not p_mine or a.assignee_user_id = auth.uid())
  ) s), '[]'::jsonb);
end $$;
revoke all on function public.work_calendar(uuid, date, date, boolean) from public, anon;
grant execute on function public.work_calendar(uuid, date, date, boolean) to authenticated;

-- ── Timeline (Gantt): projects, dated tasks, milestones and blockers overlapping [from, to] ──
create or replace function public.work_timeline(p_business uuid, p_from date, p_to date, p_project uuid default null)
returns jsonb language plpgsql stable security invoker set search_path = public as $$
begin
  if p_to < p_from or p_to - p_from > 366 then
    raise exception 'Pick a range of up to a year.' using errcode = 'P0001', hint = 'invalid_range';
  end if;
  return jsonb_build_object(
    'from', p_from, 'to', p_to,
    'projects', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'color', p.color, 'status', p.status,
                   'startDate', p.start_date, 'dueDate', p.due_date) order by coalesce(p.start_date, p.due_date))
                 from public.projects p
                where p.business_id = p_business and (p_project is null or p.id = p_project)
                  and coalesce(p.start_date, p.due_date) <= p_to and coalesce(p.due_date, p.start_date) >= p_from), '[]'),
    'tasks', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title, 'projectId', t.project_id,
                   'parentTaskId', t.parent_task_id, 'status', t.status, 'priority', t.priority,
                   'assigneeUserId', t.assignee_user_id, 'startDate', coalesce(t.start_date, t.due_date),
                   'dueDate', coalesce(t.due_date, t.start_date), 'estimateMinutes', t.estimate_minutes)
                   order by coalesce(t.start_date, t.due_date), t.position)
                 from public.tasks t
                where t.business_id = p_business and (p_project is null or t.project_id = p_project)
                  and coalesce(t.start_date, t.due_date) <= p_to and coalesce(t.due_date, t.start_date) >= p_from), '[]'),
    'milestones', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'projectId', m.project_id, 'title', m.title,
                   'dueDate', m.due_date, 'status', m.status) order by m.due_date)
                 from public.project_milestones m
                where m.business_id = p_business and (p_project is null or m.project_id = p_project)
                  and m.due_date between p_from and p_to), '[]'),
    'dependencies', coalesce((select jsonb_agg(jsonb_build_object('taskId', d.task_id, 'dependsOnTaskId', d.depends_on_task_id, 'kind', d.kind))
                 from public.task_dependencies d join public.tasks t on t.id = d.task_id
                where d.business_id = p_business and (p_project is null or t.project_id = p_project)), '[]'));
end $$;
revoke all on function public.work_timeline(uuid, date, date, uuid) from public, anon;
grant execute on function public.work_timeline(uuid, date, date, uuid) to authenticated;

-- ── Workload: per member — open, overdue, estimated hours due this week, on leave today ──
create or replace function public.work_workload(p_business uuid)
returns jsonb language sql stable security invoker set search_path = public as $$
  with today as (select public.business_today() as d),
  week as (select d, d - ((extract(dow from d)::int + 1) % 7) as ws from today),
  opn as (select * from public.tasks where business_id = p_business and status not in ('done','cancelled'))
  select jsonb_build_object(
    'today', (select d from week), 'weekStart', (select ws from week), 'weekEnd', (select ws + 6 from week),
    'unassigned', (select count(*) from opn where assignee_user_id is null),
    'members', coalesce((select jsonb_agg(x order by (x->>'estimatedHoursThisWeek')::numeric desc, x->>'name') from (
      select jsonb_build_object(
        'userId', m.user_id, 'role', m.role,
        'name', coalesce(nullif(trim(m.display_name), ''), e.full_name, ''),
        'active', count(o.id),
        'inProgress', count(o.id) filter (where o.status = 'in_progress'),
        'blocked', count(o.id) filter (where o.status = 'blocked'),
        'overdue', count(o.id) filter (where o.due_date < w.d),
        'dueThisWeek', count(o.id) filter (where o.due_date between w.ws and w.ws + 6),
        'estimatedHoursThisWeek', round(coalesce(sum(o.estimate_minutes) filter (where o.due_date between w.ws and w.ws + 6), 0) / 60.0, 1),
        'unestimatedThisWeek', count(o.id) filter (where o.due_date between w.ws and w.ws + 6 and o.estimate_minutes is null),
        'onLeaveToday', exists (select 1 from public.leave_requests l where l.business_id = p_business and l.user_id = m.user_id
                                  and l.status = 'approved' and w.d between l.start_date and l.end_date)) x
        from public.business_members m
        cross join week w
        left join public.employees e on e.business_id = m.business_id and e.user_id = m.user_id
        left join opn o on o.assignee_user_id = m.user_id
       where m.business_id = p_business
       group by m.user_id, m.role, m.display_name, e.full_name, w.d, w.ws) s), '[]'));
$$;
revoke all on function public.work_workload(uuid) from public, anon;
grant execute on function public.work_workload(uuid) to authenticated;

-- ── One-time import from the workspace JSON blobs (idempotent) ───────────────
create or replace function public.os_try_date(p text)
returns date language plpgsql immutable as $$
begin
  if p is null or p !~ '^\d{4}-\d{2}-\d{2}' then return null; end if;
  return left(p, 10)::date;
exception when others then return null;
end $$;

create or replace function public.work_import_workspace(p_business uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  blob jsonb; r jsonb; v_id uuid; v_user uuid; dep text;
  n_projects int := 0; n_tasks int := 0; n_milestones int := 0; n_comments int := 0; n_deps int := 0; n_members int := 0;
  st text; pr text;
begin
  if not public.has_business_role(p_business, array['owner','admin']) then
    raise exception 'Only the owner or an admin can import.' using errcode = 'P0001', hint = 'import_forbidden';
  end if;
  perform set_config('raqimo.silent', 'on', true);  -- no notification storm for historical rows
  perform pg_advisory_xact_lock(hashtext('work_import:' || p_business::text));

  -- Projects
  select data into blob from public.workspace_collections where business_id = p_business and collection = 'projects';
  for r in select * from jsonb_array_elements(case when jsonb_typeof(blob) = 'array' then blob else '[]' end) loop
    continue when coalesce(trim(r->>'name'), '') = '' or coalesce(r->>'id', '') = '';
    st := case r->>'status' when 'Planning' then 'planning' when 'Active' then 'active' when 'On Hold' then 'on_hold'
            when 'Completed' then 'done' when 'Archived' then 'archived' else 'active' end;
    pr := case r->>'priority' when 'Low' then 'low' when 'Medium' then 'medium' when 'High' then 'high' when 'Urgent' then 'urgent' else 'none' end;
    insert into public.projects (business_id, name, description, status, priority, owner_user_id, start_date, due_date, budget,
                                 board_template, tags, import_ref)
    values (p_business, left(trim(r->>'name'), 200), left(r->>'description', 4000), st, pr,
            public.os_import_user(p_business, r->>'ownerId'),
            public.os_try_date(r->>'startDate'),
            case when public.os_try_date(r->>'dueDate') >= coalesce(public.os_try_date(r->>'startDate'), '-infinity'::date)
                 then public.os_try_date(r->>'dueDate') end,
            case when (r->>'budget') ~ '^\d+(\.\d+)?$' and (r->>'budget')::numeric > 0 then (r->>'budget')::numeric end,
            case when r->>'templateId' in ('general','software','marketing','client','personal') then r->>'templateId' else 'general' end,
            coalesce(array(select left(x, 40) from jsonb_array_elements_text(case when jsonb_typeof(r->'labels') = 'array' then r->'labels' else '[]' end) x limit 20), '{}'),
            r->>'id')
    on conflict (business_id, import_ref) where import_ref is not null do nothing
    returning id into v_id;
    if v_id is not null then
      n_projects := n_projects + 1;
      for dep in select jsonb_array_elements_text(case when jsonb_typeof(r->'memberIds') = 'array' then r->'memberIds' else '[]' end) loop
        v_user := public.os_import_user(p_business, dep);
        if v_user is not null then
          insert into public.project_members (business_id, project_id, user_id) values (p_business, v_id, v_user) on conflict do nothing;
          n_members := n_members + 1;
        end if;
      end loop;
      v_id := null;
    end if;
  end loop;

  -- Milestones
  select data into blob from public.workspace_collections where business_id = p_business and collection = 'milestones';
  for r in select * from jsonb_array_elements(case when jsonb_typeof(blob) = 'array' then blob else '[]' end) loop
    continue when coalesce(trim(r->>'title'), '') = '' or public.os_try_date(r->>'dueDate') is null;
    insert into public.project_milestones (business_id, project_id, title, due_date, status, import_ref)
    select p_business, p.id, left(trim(r->>'title'), 200), public.os_try_date(r->>'dueDate'),
           case when r->>'status' in ('upcoming','at_risk','completed') then r->>'status' else 'upcoming' end, r->>'id'
      from public.projects p where p.business_id = p_business and p.import_ref = r->>'projectId'
    on conflict (business_id, import_ref) where import_ref is not null do nothing;
    if found then n_milestones := n_milestones + 1; end if;
  end loop;

  -- Tasks (two passes: rows, then parents and dependencies)
  select data into blob from public.workspace_collections where business_id = p_business and collection = 'tasks';
  for r in select * from jsonb_array_elements(case when jsonb_typeof(blob) = 'array' then blob else '[]' end) loop
    continue when coalesce(trim(r->>'title'), '') = '' or coalesce(r->>'id', '') = '';
    st := case r->>'status' when 'Backlog' then 'backlog' when 'To Do' then 'todo' when 'In Progress' then 'in_progress'
            when 'In Review' then 'review' when 'Blocked' then 'blocked' when 'Done' then 'done' when 'Cancelled' then 'cancelled' else 'todo' end;
    pr := case r->>'priority' when 'Low' then 'low' when 'Medium' then 'medium' when 'High' then 'high' when 'Urgent' then 'urgent' else 'none' end;
    insert into public.tasks (business_id, project_id, title, description, status, priority, assignee_user_id, created_by,
                              start_date, due_date, estimate_minutes, actual_minutes, tags,
                              deal_id, customer_id, company_id, import_ref)
    values (p_business,
            (select id from public.projects where business_id = p_business and import_ref = r->>'projectId'),
            left(trim(r->>'title'), 300), left(r->>'description', 4000), st, pr,
            public.os_import_user(p_business, r->>'assigneeId'),
            coalesce(public.os_import_user(p_business, r->>'reporterId'), auth.uid()),
            public.os_try_date(r->>'startDate'),
            case when public.os_try_date(r->>'dueDate') >= coalesce(public.os_try_date(r->>'startDate'), '-infinity'::date)
                 then public.os_try_date(r->>'dueDate') end,
            case when (r->>'estimatedMinutes') ~ '^\d+$' and (r->>'estimatedMinutes')::bigint between 1 and 100000 then (r->>'estimatedMinutes')::int end,
            case when (r->>'actualMinutes') ~ '^\d+$' and (r->>'actualMinutes')::bigint <= 1000000 then (r->>'actualMinutes')::int else 0 end,
            coalesce(array(select left(x, 40) from jsonb_array_elements_text(case when jsonb_typeof(r->'labels') = 'array' then r->'labels' else '[]' end) x limit 20), '{}'),
            case when r->>'relatedEntityType' = 'deal' then (select id from public.deals where business_id = p_business and id = public.safe_uuid(r->>'relatedEntityId')) end,
            case when r->>'relatedEntityType' in ('contact','lead','customer') then (select id from public.customers where business_id = p_business and id = public.safe_uuid(r->>'relatedEntityId')) end,
            case when r->>'relatedEntityType' = 'company' then (select id from public.companies where business_id = p_business and id = public.safe_uuid(r->>'relatedEntityId')) end,
            r->>'id')
    on conflict (business_id, import_ref) where import_ref is not null do nothing;
    if found then n_tasks := n_tasks + 1; end if;
  end loop;
  for r in select * from jsonb_array_elements(case when jsonb_typeof(blob) = 'array' then blob else '[]' end) loop
    if coalesce(r->>'parentTaskId', '') <> '' then
      begin
        update public.tasks c set parent_task_id = p.id
          from public.tasks p
         where c.business_id = p_business and c.import_ref = r->>'id' and c.parent_task_id is null
           and p.business_id = p_business and p.import_ref = r->>'parentTaskId' and p.id <> c.id;
      exception when others then null;  -- a looped parent chain in the blob is dropped, not fatal
      end;
    end if;
    for dep in select jsonb_array_elements_text(case when jsonb_typeof(r->'dependencyIds') = 'array' then r->'dependencyIds' else '[]' end) loop
      begin
        insert into public.task_dependencies (business_id, task_id, depends_on_task_id, kind)
        select p_business, a.id, b.id, 'blocks' from public.tasks a, public.tasks b
         where a.business_id = p_business and a.import_ref = r->>'id'
           and b.business_id = p_business and b.import_ref = dep and a.id <> b.id
        on conflict do nothing;
        if found then n_deps := n_deps + 1; end if;
      exception when others then null;  -- cycles in the old data are skipped
      end;
    end loop;
  end loop;

  -- Comments
  select data into blob from public.workspace_collections where business_id = p_business and collection = 'comments';
  for r in select * from jsonb_array_elements(case when jsonb_typeof(blob) = 'array' then blob else '[]' end) loop
    continue when coalesce(trim(r->>'content'), '') = '' or coalesce(r->>'id', '') = '';
    insert into public.task_comments (business_id, task_id, author_user_id, body, import_ref, created_at)
    select p_business, t.id, coalesce(public.os_import_user(p_business, r->>'authorId'), auth.uid()),
           left(trim(r->>'content'), 4000), r->>'id',
           coalesce((select (r->>'createdAt')::timestamptz where (r->>'createdAt') ~ '^\d{4}-\d{2}-\d{2}T'), now())
      from public.tasks t where t.business_id = p_business and t.import_ref = r->>'taskId'
    on conflict (business_id, import_ref) where import_ref is not null do nothing;
    if found then n_comments := n_comments + 1; end if;
  end loop;

  return jsonb_build_object('projects', n_projects, 'projectMembers', n_members, 'milestones', n_milestones,
                            'tasks', n_tasks, 'dependencies', n_deps, 'comments', n_comments);
end $$;

-- Web team-member id → auth user on this team (or null). "me" = the person running the import.
create or replace function public.os_import_user(p_business uuid, p_ref text)
returns uuid language sql stable security definer set search_path = public as $$
  select m.user_id from public.business_members m
   where m.business_id = p_business
     and m.user_id = case when p_ref = 'me' then auth.uid() else public.safe_uuid(p_ref) end;
$$;
revoke all on function public.os_import_user(uuid, text), public.os_try_date(text) from public, anon, authenticated;
revoke all on function public.work_import_workspace(uuid) from public, anon;
grant execute on function public.work_import_workspace(uuid) to authenticated;
