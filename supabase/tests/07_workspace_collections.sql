-- Workspace collections: team-shared module storage with optimistic versioning.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('70000000-0000-0000-0000-000000000001', 'owner@ws.test'),
  ('70000000-0000-0000-0000-000000000002', 'viewer@ws.test'),
  ('70000000-0000-0000-0000-000000000009', 'rival@ws.test')
on conflict do nothing;

begin;
set local "request.jwt.claim.sub" = '70000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('b7000000-0000-0000-0000-000000000001', '70000000-0000-0000-0000-000000000001', 'WS Co');
reset role;
insert into public.business_members (business_id, user_id, role) values ('b7000000-0000-0000-0000-000000000001', '70000000-0000-0000-0000-000000000002', 'viewer');

set local "request.jwt.claim.sub" = '70000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$ declare v bigint; begin
  v := public.workspace_save('b7000000-0000-0000-0000-000000000001', 'leads', '[{"id":"l1"}]', 0);
  if v <> 1 then raise exception 'FAIL first save %', v; end if;
  v := public.workspace_save('b7000000-0000-0000-0000-000000000001', 'leads', '[{"id":"l1"},{"id":"l2"}]', 1);
  if v <> 2 then raise exception 'FAIL second save %', v; end if;
  begin
    perform public.workspace_save('b7000000-0000-0000-0000-000000000001', 'leads', '[]', 1);
    raise exception 'FAIL stale save accepted';
  exception when sqlstate 'P0001' then if sqlerrm like 'FAIL%' then raise; end if; end;
  begin
    perform public.workspace_save('b7000000-0000-0000-0000-000000000001', 'invoices', '[]', 0);
    raise exception 'FAIL finance collection accepted';
  exception when check_violation then null; end;
  raise notice 'PASS 1 versioned saves';
end $$;
reset role;

-- Viewer reads, can't write; another business sees nothing.
set local "request.jwt.claim.sub" = '70000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ begin
  if (select jsonb_array_length(data) from public.workspace_collections where collection = 'leads') <> 2 then raise exception 'FAIL viewer read'; end if;
  begin
    perform public.workspace_save('b7000000-0000-0000-0000-000000000001', 'leads', '[]', 2);
    raise exception 'FAIL viewer wrote';
  exception when sqlstate '42501' then null; end;
  raise notice 'PASS 2 viewer read-only';
end $$;
reset role;
set local "request.jwt.claim.sub" = '70000000-0000-0000-0000-000000000009';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.workspace_collections) then raise exception 'FAIL tenant isolation'; end if;
  raise notice 'PASS 3 tenant isolation';
end $$;
reset role;
rollback;
