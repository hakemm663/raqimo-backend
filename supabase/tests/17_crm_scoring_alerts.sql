-- CRM gaps: lead score (rules, reasons, triggers, locked), stale-deal + overdue follow-up sweep,
-- deal → project (roles, idempotent, lost deals refused).
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a7000000-0000-0000-0000-000000000001', 'owner@score.test'),
  ('a7000000-0000-0000-0000-000000000002', 'sales@score.test'),
  ('a7000000-0000-0000-0000-000000000003', 'other@score.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c7000000-0000-0000-0000-000000000001', 'a7000000-0000-0000-0000-000000000001', 'Score Co');
reset role;
set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values
  ('c7000000-0000-0000-0000-000000000001', 'a7000000-0000-0000-0000-000000000002', 'sales');

-- Sales adds a referral lead; it is scored on insert.
set local "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.customers (id, business_id, code, name, lifecycle_stage, lead_status, source) values
  ('f7000000-0000-0000-0000-000000000001', 'c7000000-0000-0000-0000-000000000001', 'C-S1', 'Hana', 'lead', 'new', 'referral'),
  ('f7000000-0000-0000-0000-000000000002', 'c7000000-0000-0000-0000-000000000001', 'C-S2', 'Cold Karim', 'lead', 'new', null);
do $$ declare c public.customers; begin
  select * into c from public.customers where id = 'f7000000-0000-0000-0000-000000000001';
  -- referral 25 + active today 20 = 45 → warm
  if c.lead_score <> 45 or c.lead_score_band <> 'warm' then raise exception 'initial score wrong: % %', c.lead_score, c.lead_score_band; end if;
  if not c.lead_score_reasons @> '[{"factor":"source","points":25}]' or not c.lead_score_reasons @> '[{"factor":"engagement","points":0}]' then
    raise exception 'reasons wrong: %', c.lead_score_reasons;
  end if;
  if (select lead_score from public.customers where id = 'f7000000-0000-0000-0000-000000000002') <> 20 then raise exception 'unknown-source score wrong'; end if;
  begin
    update public.customers set lead_score = 99 where id = c.id;
    raise exception 'score edited';
  exception when raise_exception then if sqlerrm not like 'The lead score%' then raise; end if; end;
end $$;

-- A meeting, a qualified status and an open deal push it to hot.
insert into public.activities (business_id, customer_id, kind, title, done_at) values
  ('c7000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000001', 'meeting', 'Intro', now());
update public.customers set lead_status = 'qualified' where id = 'f7000000-0000-0000-0000-000000000001';
insert into public.deals (id, business_id, customer_id, title, value, owner_user_id) values
  ('17000000-0000-0000-0000-000000000071', 'c7000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000001', 'Hana site', 5000,
   'a7000000-0000-0000-0000-000000000002');
do $$ declare c public.customers; begin
  select * into c from public.customers where id = 'f7000000-0000-0000-0000-000000000001';
  -- 25 + 20 + (6 logged + 8 meeting + 10 qualified) + (8 open deal + 6 value) = 83
  if c.lead_score <> 83 or c.lead_score_band <> 'hot' then raise exception 'engaged score wrong: % %', c.lead_score, c.lead_score_reasons; end if;
end $$;
update public.customers set lead_status = 'unqualified' where id = 'f7000000-0000-0000-0000-000000000002';
do $$ begin
  if (select lead_score || lead_score_band from public.customers where id = 'f7000000-0000-0000-0000-000000000002') <> '0cold' then raise exception 'unqualified not zeroed'; end if;
end $$;

-- Sales cannot start a project, and cannot fake deal activity.
do $$ begin
  begin
    perform public.crm_deal_to_project('c7000000-0000-0000-0000-000000000001', '17000000-0000-0000-0000-000000000071');
    raise exception 'sales started a project';
  exception when insufficient_privilege then null; end;
  update public.deals set last_activity_at = now() - interval '30 days', stale_alerted_at = now() where id = '17000000-0000-0000-0000-000000000071';
  if (select last_activity_at < now() - interval '1 day' or stale_alerted_at is not null from public.deals where id = '17000000-0000-0000-0000-000000000071') then
    raise exception 'deal activity fields writable';
  end if;
end $$;
reset role;

-- Time passes (service role rewinds): the deal goes stale, a follow-up is 3 days overdue.
set local "request.jwt.claim.sub" = '';
update public.deals set last_activity_at = now() - interval '20 days' where id = '17000000-0000-0000-0000-000000000071';
insert into public.activities (id, business_id, customer_id, kind, title, due_at) values
  ('18000000-0000-0000-0000-000000000071', 'c7000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000001', 'follow_up', 'Send quote', now() - interval '3 days');
do $$ declare r jsonb; n int; begin
  r := public.crm_daily_sweep();
  if (r->>'staleDeals')::int <> 1 or (r->>'overdueFollowups')::int <> 1 then raise exception 'sweep counts wrong: %', r; end if;
  select count(*) into n from public.notifications where user_id = 'a7000000-0000-0000-0000-000000000002' and type = 'deals_stale';
  if n <> 1 then raise exception 'deal owner not alerted: %', n; end if;
  select count(*) into n from public.notifications where user_id = 'a7000000-0000-0000-0000-000000000001' and type = 'followups_overdue';
  if n <> 1 then raise exception 'managers not alerted: %', n; end if;
  -- Second run: nothing new.
  r := public.crm_daily_sweep();
  if (r->>'staleDeals')::int <> 0 or (r->>'overdueFollowups')::int <> 0 then raise exception 'sweep repeated: %', r; end if;
end $$;

-- Owner: deal → project (idempotent); a lost deal is refused; the note revives the deal.
set local "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$ declare r jsonb; r2 jsonb; p public.projects; begin
  r := public.crm_deal_to_project('c7000000-0000-0000-0000-000000000001', '17000000-0000-0000-0000-000000000071', null, 'client', null, null);
  if not (r->>'created')::boolean then raise exception 'project not created'; end if;
  select * into p from public.projects where id = (r->>'projectId')::uuid;
  if p.name <> 'Hana site' or p.customer_id <> 'f7000000-0000-0000-0000-000000000001' or p.owner_user_id <> 'a7000000-0000-0000-0000-000000000002'
     or p.budget <> 5000 or p.start_date <> public.business_today() then
    raise exception 'project wrong: %', row_to_json(p);
  end if;
  if not exists (select 1 from public.project_members where project_id = p.id and user_id = 'a7000000-0000-0000-0000-000000000002' and role = 'lead') then
    raise exception 'deal owner not on project';
  end if;
  if (select last_activity_at < now() - interval '1 minute' from public.deals where id = '17000000-0000-0000-0000-000000000071') then
    raise exception 'project note did not touch the deal';
  end if;
  r2 := public.crm_deal_to_project('c7000000-0000-0000-0000-000000000001', '17000000-0000-0000-0000-000000000071');
  if (r2->>'created')::boolean or r2->>'projectId' <> r->>'projectId' then raise exception 'not idempotent: %', r2; end if;
  update public.deals set stage = 'lost' where id = '17000000-0000-0000-0000-000000000071';
  delete from public.projects where id = p.id;
  begin
    perform public.crm_deal_to_project('c7000000-0000-0000-0000-000000000001', '17000000-0000-0000-0000-000000000071');
    raise exception 'lost deal accepted';
  exception when raise_exception then if sqlerrm not like 'This deal was lost%' then raise; end if; end;
  begin
    perform public.crm_deal_to_project('c7000000-0000-0000-0000-000000000001', 'a7000000-0000-0000-0000-000000000009');
    raise exception 'missing deal accepted';
  exception when raise_exception then if sqlerrm not like 'Deal not found%' then raise; end if; end;
end $$;
reset role;

-- Another tenant cannot use the RPC on this business.
set local "request.jwt.claim.sub" = 'a7000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  perform public.crm_deal_to_project('c7000000-0000-0000-0000-000000000001', '17000000-0000-0000-0000-000000000071');
  raise exception 'outsider started a project';
exception when insufficient_privilege then null; end $$;
reset role;
rollback;
