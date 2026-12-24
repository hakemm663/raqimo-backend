-- Notification choices belong to one person: nobody else reads or changes them.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values ('ad000000-0000-0000-0000-000000000001', 'a@prefs.test'), ('ad000000-0000-0000-0000-000000000002', 'b@prefs.test') on conflict do nothing;
insert into public.profiles (id) values ('ad000000-0000-0000-0000-000000000001'), ('ad000000-0000-0000-0000-000000000002') on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'ad000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$
declare n int;
begin
  update public.profiles set notification_prefs = '{"muted":["tasks"]}' where id = 'ad000000-0000-0000-0000-000000000001';
  if (select notification_prefs->'muted'->>0 from public.profiles where id = 'ad000000-0000-0000-0000-000000000001') <> 'tasks' then raise exception 'FAIL own choice not saved'; end if;
  update public.profiles set notification_prefs = '{"muted":["money"]}' where id = 'ad000000-0000-0000-0000-000000000002';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL changed another person'; end if;
  begin
    update public.profiles set notification_prefs = '[]' where id = 'ad000000-0000-0000-0000-000000000001';
    raise exception 'FAIL a list was accepted';
  exception when check_violation then null; end;
  raise notice 'PASS notification choices are private and well formed';
end $$;
rollback;
