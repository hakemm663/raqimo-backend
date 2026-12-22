-- Raqimo autonomous agent — 4/7: task_templates.
-- Problem: when a deal was won nobody got the onboarding work — the owner had to
-- create every task by hand. A template is a checklist tied to a trigger
-- (deal_won, invoice_paid, ...): each item says which ROLE does it and how many
-- days after the trigger it is due. The automation chain (lifecycle/work modules)
-- creates the tasks and picks the least-busy member with that role.
-- ADDITIVE ONLY. Idempotent. Never applied by the agent team — owner approves.
--
-- Idempotent task creation needs no new column: use tasks.import_ref
-- (unique per business), e.g. 'tpl:<template_id>:<deal_id>:<item_index>'.
--
-- Access: any member reads (assignees can see why a task exists); owner/admin write.

create table if not exists public.task_templates (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  trigger text not null default 'deal_won',
  business_type text,
  items jsonb not null default '[]'::jsonb,
  active boolean not null default true,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $$ begin
  alter table public.task_templates add constraint task_templates_trigger_chk
    check (trigger in ('deal_won','invoice_paid','project_created','lead_qualified','manual'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.task_templates add constraint task_templates_name_chk
    check (length(btrim(name)) between 1 and 120);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.task_templates add constraint task_templates_items_chk
    check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) <= 50);
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.task_templates add constraint task_templates_business_type_chk
    check (business_type is null or length(business_type) <= 40);
exception when duplicate_object then null; end $$;

create index if not exists task_templates_business_idx on public.task_templates (business_id, trigger) where active;
create unique index if not exists task_templates_name_uq on public.task_templates (business_id, name);

-- Every item: {title (1..200), role? (a member role; null = anyone / the owner), due_days (or dueDays) 0..365,
--              description? (<=2000), priority? none|low|medium|high|urgent, estimate_minutes? 0..100000,
--              job_title? (free-text hint, e.g. 'Designer' — roles are access roles, job titles say who does what)}
create or replace function public.os_task_template_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare it jsonb; i int := 0; v_due numeric; v_est numeric; ok boolean;
begin
  for it in select value from jsonb_array_elements(new.items) loop
    i := i + 1;
    ok := jsonb_typeof(it) = 'object';
    if ok then
      v_due := case when jsonb_typeof(it -> 'due_days') = 'number' then (it ->> 'due_days')::numeric
                    when not it ? 'due_days' and jsonb_typeof(it -> 'dueDays') = 'number' then (it ->> 'dueDays')::numeric end;
      v_est := case when jsonb_typeof(it -> 'estimate_minutes') = 'number' then (it ->> 'estimate_minutes')::numeric end;
      ok := coalesce(length(btrim(it ->> 'title')), 0) between 1 and 200
        and (it ->> 'role' is null or it ->> 'role' in ('owner','admin','accountant','viewer','sales','courier','staff','cashier'))
        and v_due is not null and v_due between 0 and 365 and v_due = trunc(v_due)
        and coalesce(length(it ->> 'description'), 0) <= 2000
        and coalesce(length(it ->> 'job_title'), 0) <= 80
        and coalesce(it ->> 'priority', 'none') in ('none','low','medium','high','urgent')
        and (coalesce(jsonb_typeof(it -> 'estimate_minutes'), 'null') = 'null' or (v_est is not null and v_est between 0 and 100000));
    end if;
    if not ok then
      raise exception 'Checklist item % is not valid: it needs a title, a valid team role (or none) and due days (0-365).', i
        using errcode = 'P0001', hint = 'task_template_invalid';
    end if;
  end loop;
  if tg_op = 'UPDATE' then
    if new.business_id <> old.business_id then
      raise exception 'A template cannot move to another business.' using errcode = 'P0001', hint = 'cross_business_reference';
    end if;
    new.updated_at := now();
  end if;
  return new;
end $$;
revoke all on function public.os_task_template_guard() from public, anon, authenticated;

drop trigger if exists task_templates_guard on public.task_templates;
create trigger task_templates_guard before insert or update on public.task_templates
  for each row execute function public.os_task_template_guard();

alter table public.task_templates enable row level security;
drop policy if exists task_templates_read on public.task_templates;
create policy task_templates_read on public.task_templates for select to authenticated
  using (public.is_business_member(business_id));
drop policy if exists task_templates_write on public.task_templates;
create policy task_templates_write on public.task_templates for all to authenticated
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

grant select, insert, update, delete on public.task_templates to authenticated;
grant all on public.task_templates to service_role;
revoke all on public.task_templates from anon;

comment on table public.task_templates is
  'Checklists the automation turns into tasks when a trigger fires (deal_won, invoice_paid, ...). items = [{title, role, due_days, description?, priority?, estimate_minutes?, job_title?}].';
