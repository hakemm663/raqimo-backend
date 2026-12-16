-- Work management (Phase A): new task/project fields, dependencies without cycles,
-- comments + mentions, attachments access, board moves, feeds, workspace import.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a4000000-0000-0000-0000-000000000001', 'owner@work.test'),
  ('a4000000-0000-0000-0000-000000000002', 'staff@work.test'),
  ('a4000000-0000-0000-0000-000000000003', 'other@work.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c4000000-0000-0000-0000-000000000001', 'a4000000-0000-0000-0000-000000000001', 'Work Co');
reset role;
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000003';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c4000000-0000-0000-0000-000000000002', 'a4000000-0000-0000-0000-000000000003', 'Other Co');
insert into public.tasks (id, business_id, title, assignee_user_id) values
  ('e4000000-0000-0000-0000-000000000099', 'c4000000-0000-0000-0000-000000000002', 'Foreign', 'a4000000-0000-0000-0000-000000000003');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('c4000000-0000-0000-0000-000000000001', 'a4000000-0000-0000-0000-000000000002', 'staff');

-- Owner plans a project with tasks.
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.projects (id, business_id, name, color, board_template, priority, start_date, due_date)
values ('d4000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000001', 'Launch', '#10B981', 'software', 'high',
        public.business_today() - 5, public.business_today() + 20);
insert into public.project_milestones (business_id, project_id, title, due_date)
values ('c4000000-0000-0000-0000-000000000001', 'd4000000-0000-0000-0000-000000000001', 'Beta', public.business_today() + 3);
insert into public.tasks (id, business_id, project_id, title, status, priority, tags, start_date, due_date, estimate_minutes, assignee_user_id) values
  ('e4000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000001', 'd4000000-0000-0000-0000-000000000001', 'A', 'todo', 'none', '{web}', public.business_today() - 2, public.business_today() - 1, 120, 'a4000000-0000-0000-0000-000000000001'),
  ('e4000000-0000-0000-0000-000000000002', 'c4000000-0000-0000-0000-000000000001', 'd4000000-0000-0000-0000-000000000001', 'B', 'todo', 'low', '{}', null, public.business_today() + 1, 60, null),
  ('e4000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000001', 'd4000000-0000-0000-0000-000000000001', 'C', 'todo', 'medium', '{}', null, public.business_today(), 90, 'a4000000-0000-0000-0000-000000000002');
do $$ begin
  -- dates and enums
  begin
    insert into public.tasks (business_id, title, start_date, due_date) values ('c4000000-0000-0000-0000-000000000001', 'bad dates', '2026-12-10', '2026-12-01');
    raise exception 'start after due allowed';
  exception when check_violation then null; end;
  begin
    insert into public.projects (business_id, name, color) values ('c4000000-0000-0000-0000-000000000001', 'x', 'red');
    raise exception 'bad colour allowed';
  exception when check_violation then null; end;
  update public.tasks set status = 'cancelled' where id = 'e4000000-0000-0000-0000-000000000002';
  update public.tasks set status = 'todo' where id = 'e4000000-0000-0000-0000-000000000002';
  -- dependencies: A waits on B, B waits on C; C waiting on A closes a loop.
  insert into public.task_dependencies (business_id, task_id, depends_on_task_id) values
    ('c4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000002'),
    ('c4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000002', 'e4000000-0000-0000-0000-000000000003');
  begin
    insert into public.task_dependencies (business_id, task_id, depends_on_task_id) values
      ('c4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000003', 'e4000000-0000-0000-0000-000000000001');
    raise exception 'dependency cycle allowed';
  exception when raise_exception then
    if sqlerrm not like '%wait on each other%' then raise; end if;
  end;
  -- "related" links never block, so they may point both ways.
  insert into public.task_dependencies (business_id, task_id, depends_on_task_id, kind) values
    ('c4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000003', 'e4000000-0000-0000-0000-000000000001', 'relates');
  begin
    insert into public.task_dependencies (business_id, task_id, depends_on_task_id) values
      ('c4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000099');
    raise exception 'cross-business dependency allowed';
  exception when raise_exception then
    if sqlerrm like '%allowed%' then raise; end if;
  end;
  -- subtasks: B under A, then A under B is a loop.
  update public.tasks set parent_task_id = 'e4000000-0000-0000-0000-000000000001' where id = 'e4000000-0000-0000-0000-000000000002';
  begin
    update public.tasks set parent_task_id = 'e4000000-0000-0000-0000-000000000002' where id = 'e4000000-0000-0000-0000-000000000001';
    raise exception 'parent cycle allowed';
  exception when raise_exception then
    if sqlerrm not like '%own subtask%' then raise; end if;
  end;
  -- feeds
  if (public.work_overview('c4000000-0000-0000-0000-000000000001')->>'overdue')::int <> 1 then raise exception 'overview overdue wrong'; end if;
  if (public.work_overview('c4000000-0000-0000-0000-000000000001')->>'open')::int <> 3 then raise exception 'overview open wrong'; end if;
  if jsonb_array_length(public.work_calendar('c4000000-0000-0000-0000-000000000001', public.business_today() - 7, public.business_today() + 7)) <> 4 then
    raise exception 'calendar should hold 3 tasks + 1 milestone';
  end if;
  if jsonb_array_length(public.work_timeline('c4000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today() + 30)->'dependencies') <> 3 then
    raise exception 'timeline dependencies wrong';
  end if;
  if jsonb_array_length(public.work_workload('c4000000-0000-0000-0000-000000000001')->'members') <> 2 then raise exception 'workload members wrong'; end if;
  -- board move: C to the top of in_progress
  perform public.work_move_task('e4000000-0000-0000-0000-000000000003', 'in_progress', 0);
  if (select status from public.tasks where id = 'e4000000-0000-0000-0000-000000000003') <> 'in_progress' then raise exception 'move failed'; end if;
end $$;

-- Staff: sees and works only their task; details stay locked; comments mention the owner.
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000002';
do $$ begin
  if (select count(*) from public.tasks) <> 1 then raise exception 'staff should see only their task'; end if;
  begin
    update public.tasks set tags = '{hack}' where id = 'e4000000-0000-0000-0000-000000000003';
    raise exception 'staff changed locked field';
  exception when raise_exception then
    if sqlerrm not like '%manager%' then raise; end if;
  end;
  perform public.work_move_task('e4000000-0000-0000-0000-000000000003', 'review', 0);
  begin
    perform public.work_move_task('e4000000-0000-0000-0000-000000000001', 'done', 0);
    raise exception 'staff moved a task that is not theirs';
  exception when raise_exception then
    if sqlerrm not like 'Task not found%' then raise; end if;
  end;
  insert into public.task_comments (business_id, task_id, body, mentions) values
    ('c4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000003', 'Ready for review @owner',
     array['a4000000-0000-0000-0000-000000000001', 'a4000000-0000-0000-0000-000000000003']::uuid[]);
  if (select cardinality(mentions) from public.task_comments) <> 1 then raise exception 'non-member mention kept'; end if;
  begin
    insert into public.task_comments (business_id, task_id, body) values
      ('c4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000001', 'not my task');
    raise exception 'staff commented on an invisible task';
  exception when insufficient_privilege then null; end;
  if not public.can_access_task_file('c4000000-0000-0000-0000-000000000001/e4000000-0000-0000-0000-000000000003/f.pdf', true) then
    raise exception 'staff cannot upload to own task';
  end if;
  if public.can_access_task_file('c4000000-0000-0000-0000-000000000001/e4000000-0000-0000-0000-000000000001/f.pdf', false) then
    raise exception 'staff can read files of an invisible task';
  end if;
  begin
    perform public.work_import_workspace('c4000000-0000-0000-0000-000000000001');
    raise exception 'staff ran the import';
  exception when raise_exception then
    if sqlerrm not like 'Only the owner%' then raise; end if;
  end;
end $$;
reset role;
do $$ begin
  if not exists (select 1 from public.notifications where user_id = 'a4000000-0000-0000-0000-000000000001' and type = 'task_mention') then
    raise exception 'mention did not notify the owner';
  end if;
end $$;

-- Outsider sees nothing of Work Co.
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.task_comments) or exists (select 1 from public.project_milestones where business_id = 'c4000000-0000-0000-0000-000000000001')
     or exists (select 1 from public.task_dependencies) then
    raise exception 'outsider sees work data';
  end if;
end $$;
reset role;

-- Import from the old JSON blobs: mapped, idempotent, silent.
insert into public.workspace_collections (business_id, collection, data) values
  ('c4000000-0000-0000-0000-000000000001', 'projects', '[{"id":"p1","name":"Old site","status":"On Hold","priority":"Urgent","templateId":"client","memberIds":["me","x"],"labels":["a"],"startDate":"2026-01-01","dueDate":"2026-02-01","budget":500}]'),
  ('c4000000-0000-0000-0000-000000000001', 'milestones', '[{"id":"m1","projectId":"p1","title":"Kickoff","dueDate":"2026-01-05","status":"completed"}]'),
  ('c4000000-0000-0000-0000-000000000001', 'tasks', '[{"id":"t1","title":"Design","status":"In Review","priority":"No Priority","projectId":"p1","assigneeId":"a4000000-0000-0000-0000-000000000002","dueDate":"2026-01-10","estimatedMinutes":90,"labels":[],"dependencyIds":["t2"]},{"id":"t2","title":"Copy","status":"Done","priority":"High","projectId":"p1","assigneeId":"me","parentTaskId":"t1","dependencyIds":["t1"]}]'),
  ('c4000000-0000-0000-0000-000000000001', 'comments', '[{"id":"k1","taskId":"t1","authorId":"me","content":"Looks good","createdAt":"2026-01-06T10:00:00Z"}]');
set local "request.jwt.claim.sub" = 'a4000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$ declare r jsonb; n int; begin
  select count(*) into n from public.notifications;
  r := public.work_import_workspace('c4000000-0000-0000-0000-000000000001');
  if r <> '{"projects":1,"projectMembers":1,"milestones":1,"tasks":2,"dependencies":1,"comments":1}'::jsonb then
    raise exception 'first import wrong: %', r;
  end if;
  if (select status from public.tasks where import_ref = 't1') <> 'review' then raise exception 'status not mapped'; end if;
  if (select priority from public.tasks where import_ref = 't1') <> 'none' then raise exception 'priority not mapped'; end if;
  if (select status from public.projects where import_ref = 'p1') <> 'on_hold' then raise exception 'project status not mapped'; end if;
  r := public.work_import_workspace('c4000000-0000-0000-0000-000000000001');
  if r <> '{"projects":0,"projectMembers":0,"milestones":0,"tasks":0,"dependencies":0,"comments":0}'::jsonb then
    raise exception 'second import not idempotent: %', r;
  end if;
end $$;
reset role;
do $$ begin
  if exists (select 1 from public.notifications n join public.tasks t on t.id = (n.data->>'entity_id')::uuid where t.import_ref is not null) then
    raise exception 'import sent notifications';
  end if;
end $$;
rollback;
