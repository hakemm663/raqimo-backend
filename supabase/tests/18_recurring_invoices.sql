-- Recurring invoices: roles, shape rules, locked run fields, the run (totals via api_create_invoice,
-- once per period, month-end dates, ending, failure reporting), pause/resume without back-fill.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a8000000-0000-0000-0000-000000000001', 'owner@recur.test'),
  ('a8000000-0000-0000-0000-000000000002', 'sales@recur.test'),
  ('a8000000-0000-0000-0000-000000000003', 'acct@recur.test'),
  ('a8000000-0000-0000-0000-000000000004', 'other@recur.test')
on conflict do nothing;
begin;
do $$ begin
  if public.os_recurring_date('2027-01-31', 'monthly', 1, 1) <> '2027-02-28' or public.os_recurring_date('2027-01-31', 'monthly', 1, 2) <> '2027-03-31'
     or public.os_recurring_date('2027-01-01', 'quarterly', 1, 1) <> '2027-04-01' or public.os_recurring_date('2027-01-01', 'weekly', 2, 1) <> '2027-01-15' then
    raise exception 'schedule dates wrong';
  end if;
end $$;

set local "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, default_vat_rate) values ('c8000000-0000-0000-0000-000000000001', 'a8000000-0000-0000-0000-000000000001', 'Recur Co', 14);
insert into public.customers (id, business_id, code, name) values
  ('f8000000-0000-0000-0000-000000000001', 'c8000000-0000-0000-0000-000000000001', 'C-R1', 'Gym Retainer');
reset role;
set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values
  ('c8000000-0000-0000-0000-000000000001', 'a8000000-0000-0000-0000-000000000002', 'sales'),
  ('c8000000-0000-0000-0000-000000000001', 'a8000000-0000-0000-0000-000000000003', 'accountant');

-- Accountant creates a monthly retainer; sales cannot; bad shapes are refused; run fields are Raqimo's.
set local "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  begin
    insert into public.recurring_invoices (business_id, customer_id, name, items, frequency, start_date) values
      ('c8000000-0000-0000-0000-000000000001', 'f8000000-0000-0000-0000-000000000001', 'Bad', '[{"description":"x","quantity":0,"unit_price":5}]', 'monthly', public.business_today());
    raise exception 'bad item accepted';
  exception when raise_exception then if sqlerrm not like 'Each line%' then raise; end if; end;
  begin
    insert into public.recurring_invoices (business_id, customer_id, name, items, frequency, start_date) values
      ('c8000000-0000-0000-0000-000000000001', 'f8000000-0000-0000-0000-000000000001', 'Past', '[{"description":"x","quantity":1,"unit_price":5}]', 'monthly', public.business_today() - 3);
    raise exception 'past start accepted';
  exception when raise_exception then if sqlerrm not like 'Start today%' then raise; end if; end;
end $$;
insert into public.recurring_invoices (id, business_id, customer_id, name, items, frequency, start_date, max_occurrences, occurrences, next_run_date) values
  ('b8000000-0000-0000-0000-000000000001', 'c8000000-0000-0000-0000-000000000001', 'f8000000-0000-0000-0000-000000000001', 'Monthly retainer',
   '[{"description":"Social media management","quantity":1,"unit_price":1000}]', 'monthly', public.business_today(), 2, 99, '2000-01-01');
do $$ declare r public.recurring_invoices; begin
  select * into r from public.recurring_invoices where id = 'b8000000-0000-0000-0000-000000000001';
  if r.occurrences <> 0 or r.next_run_date <> public.business_today() then raise exception 'run fields not reset on insert: % %', r.occurrences, r.next_run_date; end if;
  update public.recurring_invoices set occurrences = 5, last_error = 'x' where id = r.id;
  if (select occurrences || coalesce(last_error, '-') from public.recurring_invoices where id = r.id) <> '0-' then raise exception 'run fields writable'; end if;
end $$;
reset role;
set local "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.recurring_invoices) then raise exception 'sales sees recurring invoices'; end if;
  begin
    insert into public.recurring_invoices (business_id, customer_id, name, items, frequency, start_date) values
      ('c8000000-0000-0000-0000-000000000001', 'f8000000-0000-0000-0000-000000000001', 'S', '[{"description":"x","quantity":1,"unit_price":5}]', 'monthly', public.business_today());
    raise exception 'sales created a schedule';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- The daily run (service role): creates one invoice with DB totals, advances, never repeats a period.
set local "request.jwt.claim.sub" = '';
do $$ declare r jsonb; i public.invoices; s public.recurring_invoices; begin
  r := public.invoice_recurring_run();
  if (r->>'created')::int <> 1 then raise exception 'run did not create: %', r; end if;
  select * into i from public.invoices where recurring_id = 'b8000000-0000-0000-0000-000000000001';
  if i.total <> 1140 or i.status <> 'sent' or i.issue_date <> public.business_today() or i.due_date <> public.business_today() + 14
     or i.created_by <> 'a8000000-0000-0000-0000-000000000003' then
    raise exception 'invoice wrong: % % % %', i.total, i.status, i.due_date, i.created_by;
  end if;
  if not exists (select 1 from public.invoice_events where invoice_id = i.id and type = 'sent') then raise exception 'sent event missing'; end if;
  select * into s from public.recurring_invoices where id = 'b8000000-0000-0000-0000-000000000001';
  if s.occurrences <> 1 or s.next_run_date <> public.os_recurring_date(s.start_date, 'monthly', 1, 1) or s.last_invoice_id <> i.id or s.status <> 'active' then
    raise exception 'schedule not advanced: %', row_to_json(s);
  end if;
  if not exists (select 1 from public.notifications where user_id = 'a8000000-0000-0000-0000-000000000001' and type = 'invoice_recurring_created') then
    raise exception 'owner not told';
  end if;
  r := public.invoice_recurring_run();
  if (r->>'created')::int <> 0 then raise exception 'ran twice in one period: %', r; end if;
  -- Second period (time passes): the 2nd of max 2 → ended.
  update public.recurring_invoices set next_run_date = public.business_today() - 1 where id = s.id;
  r := public.invoice_recurring_run();
  if (r->>'created')::int <> 1 or (select status from public.recurring_invoices where id = s.id) <> 'ended' then raise exception 'did not end: %', r; end if;
  if (select count(*) from public.invoices where recurring_id = s.id) <> 2 then raise exception 'wrong invoice count'; end if;
end $$;

-- A weekly schedule whose current period was already invoiced by a concurrent run.
insert into public.recurring_invoices (id, business_id, customer_id, name, items, frequency, start_date) values
  ('b8000000-0000-0000-0000-000000000002', 'c8000000-0000-0000-0000-000000000001', 'f8000000-0000-0000-0000-000000000001', 'Weekly cleaning',
   '[{"description":"Cleaning","quantity":1,"unit_price":200}]', 'weekly', public.business_today());
do $$ declare r jsonb; begin
  -- Pretend this period was already invoiced by a concurrent run: skipped, schedule still advances.
  insert into public.invoices (business_id, customer_id, status, recurring_id, recurring_period)
  values ('c8000000-0000-0000-0000-000000000001', 'f8000000-0000-0000-0000-000000000001', 'draft', 'b8000000-0000-0000-0000-000000000002', public.business_today());
  r := public.invoice_recurring_run();
  if (r->>'skipped')::int <> 1 or (r->>'created')::int <> 0 then raise exception 'duplicate period not skipped: %', r; end if;
  if (select next_run_date from public.recurring_invoices where id = 'b8000000-0000-0000-0000-000000000002') <> public.business_today() + 7 then
    raise exception 'skipped period did not advance';
  end if;
end $$;

-- Owner pauses, time passes, resumes: no back-fill.
set local "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-000000000001';
set local role authenticated;
update public.recurring_invoices set status = 'paused' where id = 'b8000000-0000-0000-0000-000000000002';
reset role;
set local "request.jwt.claim.sub" = '';
update public.recurring_invoices set next_run_date = public.business_today() - 21, occurrences = 1, start_date = public.business_today() - 28
 where id = 'b8000000-0000-0000-0000-000000000002';
set local "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-000000000001';
set local role authenticated;
update public.recurring_invoices set status = 'active' where id = 'b8000000-0000-0000-0000-000000000002';
do $$ declare s public.recurring_invoices; begin
  select * into s from public.recurring_invoices where id = 'b8000000-0000-0000-0000-000000000002';
  if s.next_run_date <> public.business_today() or s.occurrences <> 4 then raise exception 'resume back-filled: % %', s.next_run_date, s.occurrences; end if;
  begin
    update public.recurring_invoices set status = 'active' where id = 'b8000000-0000-0000-0000-000000000001';
    raise exception 'ended schedule reopened';
  exception when raise_exception then if sqlerrm not like 'This schedule has ended%' then raise; end if; end;
end $$;
reset role;

-- Another tenant sees nothing.
set local "request.jwt.claim.sub" = 'a8000000-0000-0000-0000-000000000004';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.recurring_invoices) then raise exception 'outsider sees schedules'; end if;
end $$;
reset role;
rollback;
