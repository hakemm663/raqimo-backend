-- Lead attribution: phone key, idempotent touches, first-touch + routing + speed-to-lead follow-up,
-- locked attribution, deal source default, marketing_attribution report, role checks.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a6000000-0000-0000-0000-000000000001', 'owner@attr.test'),
  ('a6000000-0000-0000-0000-000000000002', 'sales@attr.test'),
  ('a6000000-0000-0000-0000-000000000003', 'acct@attr.test'),
  ('a6000000-0000-0000-0000-000000000004', 'other@attr.test')
on conflict do nothing;
begin;

do $$ begin
  if public.os_phone_key('+20 100 123 4567') <> '201001234567' then raise exception 'phone key +20'; end if;
  if public.os_phone_key('01001234567') <> '201001234567' then raise exception 'phone key local'; end if;
  if public.os_phone_key('00201001234567') <> '201001234567' then raise exception 'phone key 00'; end if;
  if public.os_phone_key('123') is not null or public.os_phone_key(null) is not null then raise exception 'phone key short'; end if;
end $$;

set local "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name, default_vat_rate) values
  ('c6000000-0000-0000-0000-000000000001', 'a6000000-0000-0000-0000-000000000001', 'Attr Co', 0);
reset role;
set local "request.jwt.claim.sub" = '';
insert into public.business_members (business_id, user_id, role) values
  ('c6000000-0000-0000-0000-000000000001', 'a6000000-0000-0000-0000-000000000002', 'sales'),
  ('c6000000-0000-0000-0000-000000000001', 'a6000000-0000-0000-0000-000000000003', 'accountant');
insert into public.social_channels (id, business_id, platform, external_id, name) values
  ('d6000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'messenger', 'page-1', 'Page');
insert into public.social_assignment_rules (business_id, strategy, member_ids) values
  ('c6000000-0000-0000-0000-000000000001', 'round_robin', array['a6000000-0000-0000-0000-000000000002']::uuid[]);

-- Webhook (service role): touch first (idempotency), then the lead, then link them.
insert into public.lead_touches (id, business_id, channel_id, kind, platform, external_id, campaign_id, campaign_name, ad_id, ad_name, form_id) values
  ('b6000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'd6000000-0000-0000-0000-000000000001',
   'lead_form', 'facebook', 'lg-1', 'cmp-1', 'Ramadan', 'ad-1', 'Video A', 'form-1');
insert into public.customers (id, business_id, code, name, phone, lifecycle_stage, lead_status) values
  ('f6000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'C-AT1', 'Salma', '0100 123 4567', 'lead', 'new'),
  ('f6000000-0000-0000-0000-000000000002', 'c6000000-0000-0000-0000-000000000001', 'C-AT2', 'Old Omar', null, 'customer', null);
update public.lead_touches set customer_id = 'f6000000-0000-0000-0000-000000000001' where id = 'b6000000-0000-0000-0000-000000000001';

do $$ declare c public.customers; n int; begin
  select * into c from public.customers where id = 'f6000000-0000-0000-0000-000000000001';
  if c.phone_key <> '201001234567' then raise exception 'phone_key not generated: %', c.phone_key; end if;
  if c.source_campaign_id <> 'cmp-1' or c.source_ad <> 'Video A' or c.source <> 'facebook_ads' or c.source_touch_at is null then
    raise exception 'first touch not recorded: % % %', c.source_campaign_id, c.source_ad, c.source;
  end if;
  if c.owner_user_id is distinct from 'a6000000-0000-0000-0000-000000000002' then raise exception 'lead not routed: %', c.owner_user_id; end if;
  select count(*) into n from public.activities where customer_id = c.id and kind = 'follow_up' and done_at is null
     and assignee_user_id = 'a6000000-0000-0000-0000-000000000002' and due_at between now() + interval '14 minutes' and now() + interval '16 minutes';
  if n <> 1 then raise exception 'speed-to-lead follow-up missing: %', n; end if;
  select count(*) into n from public.notifications where user_id = 'a6000000-0000-0000-0000-000000000002' and type = 'followup_assigned';
  if n <> 1 then raise exception 'follow-up not notified: %', n; end if;
end $$;

-- Meta retries the same lead → unique violation; the webhook skips it.
do $$ begin
  insert into public.lead_touches (business_id, kind, platform, external_id) values ('c6000000-0000-0000-0000-000000000001', 'lead_form', 'facebook', 'lg-1');
  raise exception 'duplicate touch accepted';
exception when unique_violation then null; end $$;

-- A later touch never overwrites the first; no second open follow-up.
insert into public.lead_touches (business_id, customer_id, channel_id, kind, platform, external_id, campaign_id, campaign_name) values
  ('c6000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000001', 'd6000000-0000-0000-0000-000000000001',
   'lead_form', 'instagram', 'lg-2', 'cmp-2', 'Eid');
-- An existing customer clicking an ad is not re-attributed.
insert into public.lead_touches (business_id, customer_id, kind, platform, external_id, campaign_id) values
  ('c6000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000002', 'ctwa', 'whatsapp', 'clid-9', 'cmp-2');
-- A chat lead (source 'whatsapp' from the inbox) that came from a click-to-WhatsApp ad becomes whatsapp_ads.
insert into public.customers (id, business_id, code, name, lifecycle_stage, lead_status, source) values
  ('f6000000-0000-0000-0000-000000000003', 'c6000000-0000-0000-0000-000000000001', 'C-AT3', 'Wa lead', 'lead', 'new', 'whatsapp');
insert into public.lead_touches (business_id, customer_id, kind, platform, external_id, campaign_id) values
  ('c6000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000003', 'ctwa', 'whatsapp', 'clid-1', 'cmp-2');
do $$ declare n int; begin
  if (select source || '/' || source_campaign_id from public.customers where id = 'f6000000-0000-0000-0000-000000000003') <> 'whatsapp_ads/cmp-2' then
    raise exception 'ctwa lead not upgraded';
  end if;
  if exists (select 1 from public.activities where customer_id = 'f6000000-0000-0000-0000-000000000003') then raise exception 'ctwa booked a call'; end if;
  if (select source_campaign_id from public.customers where id = 'f6000000-0000-0000-0000-000000000001') <> 'cmp-1' then raise exception 'first touch overwritten'; end if;
  if (select source_campaign_id from public.customers where id = 'f6000000-0000-0000-0000-000000000002') is not null then raise exception 'customer re-attributed'; end if;
  select count(*) into n from public.activities where customer_id = 'f6000000-0000-0000-0000-000000000001' and done_at is null;
  if n <> 1 then raise exception 'duplicate follow-up: %', n; end if;
end $$;

-- Spend synced by the daily job.
insert into public.ad_campaigns (id, business_id, ad_account_id, external_id, name, currency) values
  ('e6000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'act_1', 'cmp-1', 'Ramadan', 'EGP'),
  ('e6000000-0000-0000-0000-000000000002', 'c6000000-0000-0000-0000-000000000001', 'act_1', 'cmp-3', 'Brand', 'EGP');
insert into public.ad_campaign_insights (campaign_id, business_id, date, spend, clicks, leads) values
  ('e6000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', public.business_today(), 500, 40, 3),
  ('e6000000-0000-0000-0000-000000000002', 'c6000000-0000-0000-0000-000000000001', public.business_today(), 200, 10, 0);

-- Sales: reads touches, cannot write them or the attribution; their deal inherits the source.
set local "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ begin
  if (select count(*) from public.lead_touches) <> 4 then raise exception 'sales cannot read touches'; end if;
  begin
    insert into public.lead_touches (business_id, kind, platform, external_id) values ('c6000000-0000-0000-0000-000000000001', 'lead_form', 'facebook', 'fake');
    raise exception 'sales wrote a touch';
  exception when insufficient_privilege then null; end;
  begin
    update public.customers set source_campaign_id = 'cmp-x' where id = 'f6000000-0000-0000-0000-000000000001';
    raise exception 'attribution edited';
  exception when raise_exception then if sqlerrm not like 'Ad attribution%' then raise; end if; end;
  if exists (select 1 from public.ad_campaigns) then raise exception 'sales sees ad spend'; end if;
  begin
    perform public.marketing_attribution('c6000000-0000-0000-0000-000000000001', public.business_today(), public.business_today(), 'source');
    raise exception 'sales ran the report';
  exception when insufficient_privilege then null; end;
end $$;
insert into public.deals (id, business_id, customer_id, title, value, stage) values
  ('17000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000001', 'Salma package', 1000, 'won');
do $$ begin
  if (select source from public.deals where id = '17000000-0000-0000-0000-000000000001') <> 'facebook_ads' then raise exception 'deal source not inherited'; end if;
end $$;
reset role;

-- Owner invoices Salma 800 (after the touch).
set local "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.invoices (id, business_id, customer_id, status, vat_rate, issue_date, due_date) values
  ('18000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000001',
   'sent', 0, public.business_today(), public.business_today() + 7);
insert into public.invoice_items (invoice_id, description, quantity, unit_price, position) values
  ('18000000-0000-0000-0000-000000000001', 'Package', 1, 800, 0);
reset role;

-- Accountant runs the report.
set local "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ declare r jsonb; row jsonb; begin
  r := public.marketing_attribution('c6000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today(), 'campaign');
  select x into row from jsonb_array_elements(r->'rows') x where x->>'key' = 'cmp-1';
  if (row->>'leads')::int <> 1 or (row->>'won')::int <> 1 or (row->>'wonValue')::numeric <> 1000
     or (row->>'revenue')::numeric <> 800 or (row->>'spend')::numeric <> 500
     or (row->>'costPerLead')::numeric <> 500 or (row->>'roas')::numeric <> 1.6 then
    raise exception 'campaign row wrong: %', row;
  end if;
  select x into row from jsonb_array_elements(r->'rows') x where x->>'key' = 'cmp-3';
  if (row->>'leads')::int <> 0 or (row->>'spend')::numeric <> 200 or row->>'costPerLead' is not null then
    raise exception 'spend-only campaign wrong: %', row;
  end if;
  if (r->'totals'->>'spend')::numeric <> 700 or (r->'totals'->>'revenue')::numeric <> 800 then raise exception 'totals wrong: %', r->'totals'; end if;

  r := public.marketing_attribution('c6000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today(), 'source');
  select x into row from jsonb_array_elements(r->'rows') x where x->>'key' = 'facebook_ads';
  if (row->>'leads')::int <> 1 or (row->>'wonValue')::numeric <> 1000 or row->>'spend' is not null then raise exception 'source row wrong: %', row; end if;
  begin
    perform public.marketing_attribution('c6000000-0000-0000-0000-000000000001', public.business_today(), public.business_today(), 'country');
    raise exception 'bad group accepted';
  exception when raise_exception then if sqlerrm not like 'Group by%' then raise; end if; end;
  begin
    perform public.marketing_attribution('c6000000-0000-0000-0000-000000000001', public.business_today(), public.business_today() - 1, 'source');
    raise exception 'bad range accepted';
  exception when raise_exception then if sqlerrm not like 'Pick a period%' then raise; end if; end;
end $$;
reset role;

-- Another tenant sees nothing.
set local "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-000000000004';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.lead_touches) or exists (select 1 from public.ad_campaign_insights) then raise exception 'outsider sees attribution'; end if;
  begin
    perform public.marketing_attribution('c6000000-0000-0000-0000-000000000001', public.business_today(), public.business_today(), 'source');
    raise exception 'outsider ran the report';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
rollback;
