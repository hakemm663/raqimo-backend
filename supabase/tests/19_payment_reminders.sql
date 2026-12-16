-- Payment reminders: settings rules + roles, claim picks the right day once, skips paid/opted-out/no-contact,
-- log is read-only for users, tenant isolation.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a9000000-0000-0000-0000-000000000001', 'owner@remind.test'),
  ('a9000000-0000-0000-0000-000000000002', 'sales@remind.test'),
  ('a9000000-0000-0000-0000-000000000003', 'other@remind.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'a9000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, default_vat_rate) values ('c9000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000001', 'Remind Co', 0);
insert into public.customers (id, business_id, code, name, email, phone) values
  ('f9000000-0000-0000-0000-000000000001', 'c9000000-0000-0000-0000-000000000001', 'C-M1', 'Late Laila', 'Laila@Example.com', '01001112222'),
  ('f9000000-0000-0000-0000-000000000002', 'c9000000-0000-0000-0000-000000000001', 'C-M2', 'No Contact', null, null),
  ('f9000000-0000-0000-0000-000000000003', 'c9000000-0000-0000-0000-000000000001', 'C-M3', 'Opted Out', 'out@example.com', null);
update public.customers set payment_reminders = false where id = 'f9000000-0000-0000-0000-000000000003';
-- Laila: due 3 days ago (offset 3 today); No Contact: due today; Opted out: due today; a paid one due today.
insert into public.invoices (id, business_id, customer_id, status, vat_rate, issue_date, due_date) values
  ('e9000000-0000-0000-0000-000000000001', 'c9000000-0000-0000-0000-000000000001', 'f9000000-0000-0000-0000-000000000001', 'sent', 0, public.business_today() - 20, public.business_today() - 3),
  ('e9000000-0000-0000-0000-000000000002', 'c9000000-0000-0000-0000-000000000001', 'f9000000-0000-0000-0000-000000000002', 'sent', 0, public.business_today() - 10, public.business_today()),
  ('e9000000-0000-0000-0000-000000000003', 'c9000000-0000-0000-0000-000000000001', 'f9000000-0000-0000-0000-000000000003', 'sent', 0, public.business_today() - 10, public.business_today()),
  ('e9000000-0000-0000-0000-000000000004', 'c9000000-0000-0000-0000-000000000001', 'f9000000-0000-0000-0000-000000000001', 'sent', 0, public.business_today() - 10, public.business_today());
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position) values
  ('e9000000-0000-0000-0000-000000000001', 'Design', 1, 500, 0), ('e9000000-0000-0000-0000-000000000002', 'Design', 1, 300, 0),
  ('e9000000-0000-0000-0000-000000000003', 'Design', 1, 300, 0), ('e9000000-0000-0000-0000-000000000004', 'Design', 1, 100, 0);
insert into public.payments (business_id, invoice_id, amount, method) values
  ('c9000000-0000-0000-0000-000000000001', 'e9000000-0000-0000-0000-000000000004', 100, 'cash');

-- Settings rules.
do $$ begin
  begin
    insert into public.invoice_reminder_settings (business_id, enabled, offsets) values ('c9000000-0000-0000-0000-000000000001', true, '{0,0}');
    raise exception 'duplicate days accepted';
  exception when raise_exception then if sqlerrm not like 'Pick up to 8%' then raise; end if; end;
  begin
    insert into public.invoice_reminder_settings (business_id, enabled, channels) values ('c9000000-0000-0000-0000-000000000001', true, '{email,whatsapp}');
    raise exception 'whatsapp without template accepted';
  exception when raise_exception then if sqlerrm not like 'Pick your WhatsApp%' then raise; end if; end;
end $$;
insert into public.invoice_reminder_settings (business_id, enabled, offsets, channels) values ('c9000000-0000-0000-0000-000000000001', true, '{7,0,3,-3}', '{email}');
do $$ begin
  if (select offsets from public.invoice_reminder_settings where business_id = 'c9000000-0000-0000-0000-000000000001') <> '{-3,0,3,7}' then raise exception 'offsets not sorted'; end if;
  begin
    insert into public.invoice_reminders (business_id, invoice_id, offset_days, channel) values ('c9000000-0000-0000-0000-000000000001', 'e9000000-0000-0000-0000-000000000001', 0, 'email');
    raise exception 'user wrote the log';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- Sales cannot see or change settings.
set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values ('c9000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000002', 'sales');
set local "request.jwt.claim.sub" = 'a9000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.invoice_reminder_settings) then raise exception 'sales sees reminder settings'; end if;
  update public.invoice_reminder_settings set enabled = false;
  if not found then null; end if;
end $$;
reset role;

-- The job claims: Laila (day 3, email), No Contact skipped; opted-out and paid ignored. Once only.
set local "request.jwt.claim.sub" = '';
do $$ declare r jsonb; begin
  if not (select enabled from public.invoice_reminder_settings where business_id = 'c9000000-0000-0000-0000-000000000001') then raise exception 'sales disabled reminders'; end if;
  r := public.invoice_reminders_claim();
  if jsonb_array_length(r) <> 1 or r->0->>'to' <> 'laila@example.com' or (r->0->>'offsetDays')::int <> 3 or (r->0->>'balance')::numeric <> 500
     or r->0->>'shareToken' is null then
    raise exception 'claim wrong: %', r;
  end if;
  if (select status || ':' || error from public.invoice_reminders where invoice_id = 'e9000000-0000-0000-0000-000000000002') <> 'skipped:no_email' then
    raise exception 'missing contact not skipped';
  end if;
  if exists (select 1 from public.invoice_reminders where invoice_id in ('e9000000-0000-0000-0000-000000000003', 'e9000000-0000-0000-0000-000000000004')) then
    raise exception 'opted-out or paid invoice reminded';
  end if;
  r := public.invoice_reminders_claim();
  if jsonb_array_length(r) <> 0 then raise exception 'claimed twice: %', r; end if;
end $$;

-- Another tenant sees nothing.
set local "request.jwt.claim.sub" = 'a9000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.invoice_reminders) or exists (select 1 from public.invoice_reminder_settings) then raise exception 'outsider sees reminders'; end if;
  begin
    perform public.invoice_reminders_claim();
    raise exception 'outsider ran the claim';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
rollback;
