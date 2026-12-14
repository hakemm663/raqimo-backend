-- Social inbox: secrets hidden, agents reply only as themselves, identity fields locked, usage scoped.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('b2000000-0000-0000-0000-000000000001', 'owner@soc.test'),
  ('b2000000-0000-0000-0000-000000000002', 'sales@soc.test'),
  ('b2000000-0000-0000-0000-000000000003', 'courier@soc.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'b2000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c2000000-0000-0000-0000-000000000001', 'b2000000-0000-0000-0000-000000000001', 'Soc Co');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('c2000000-0000-0000-0000-000000000001', 'b2000000-0000-0000-0000-000000000002', 'sales'),
  ('c2000000-0000-0000-0000-000000000001', 'b2000000-0000-0000-0000-000000000003', 'courier');
-- Service role (webhook) creates channel, secret, conversation, inbound message, usage.
insert into public.social_channels (id, business_id, platform, external_id, name) values
  ('d2000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000001', 'whatsapp', '1234567890', 'Main line');
insert into public.social_channel_secrets (channel_id, access_token_enc) values ('d2000000-0000-0000-0000-000000000001', 'enc:xyz');
insert into public.social_conversations (id, business_id, channel_id, platform, external_user_id, display_name, last_inbound_at)
  values ('e2000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000001', 'd2000000-0000-0000-0000-000000000001', 'whatsapp', '201000000000', 'Mona', now());
insert into public.social_messages (business_id, conversation_id, direction, author, body, external_id)
  values ('c2000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000001', 'in', 'customer', 'Hi, price?', 'wamid.1');
insert into public.usage_events (business_id, source, kind, category, billable, cost_usd, ref_id)
  values ('c2000000-0000-0000-0000-000000000001', 'whatsapp', 'message', 'service', true, 0.0036, 'wamid.2'),
         ('c2000000-0000-0000-0000-000000000001', 'ai', 'ai_reply', 'llama', false, 0.0012, 'x1');

-- Sales rep: reads inbox, replies as self, cannot read secrets, cannot fake AI/customer, cannot rewrite identity.
set local "request.jwt.claim.sub" = 'b2000000-0000-0000-0000-000000000002';
set local role authenticated;
do $$ begin
  if (select count(*) from public.social_messages) <> 1 then raise exception 'FAIL sales cannot read thread'; end if;
  begin
    if exists (select 1 from public.social_channel_secrets) then raise exception 'FAIL secrets readable'; end if;
  exception when insufficient_privilege then null; end;
  insert into public.social_messages (business_id, conversation_id, direction, author, author_user_id, body, status)
    values ('c2000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000001', 'out', 'agent', auth.uid(), 'Hello!', 'queued');
  begin
    insert into public.social_messages (business_id, conversation_id, direction, author, body)
      values ('c2000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000001', 'in', 'customer', 'fake');
    raise exception 'FAIL faked inbound';
  exception when insufficient_privilege then null; end;
  begin
    update public.social_conversations set external_user_id = 'x' where id = 'e2000000-0000-0000-0000-000000000001';
    raise exception 'FAIL identity changed';
  exception when sqlstate 'P0001' then null; end;
  update public.social_conversations set unread_count = 0, status = 'closed' where id = 'e2000000-0000-0000-0000-000000000001';
  if exists (select 1 from public.usage_events) then raise exception 'FAIL sales sees usage'; end if;
  begin perform public.usage_summary('c2000000-0000-0000-0000-000000000001', public.business_today() - 30, public.business_today()); raise exception 'FAIL sales usage summary';
  exception when insufficient_privilege then null; end;
  begin
    update public.social_channels set ai_mode = 'auto';
    if exists (select 1 from public.social_channels where ai_mode = 'auto') then raise exception 'FAIL sales changed AI mode'; end if;
  end;
  raise notice 'PASS sales rules';
end $$;
reset role;

-- Courier sees nothing of the inbox.
set local "request.jwt.claim.sub" = 'b2000000-0000-0000-0000-000000000003';
set local role authenticated;
do $$ begin
  if exists (select 1 from public.social_conversations) or exists (select 1 from public.social_messages) then raise exception 'FAIL courier sees inbox'; end if;
  raise notice 'PASS courier blocked';
end $$;
reset role;

-- Owner: usage summary, AI mode change; cannot change channel identity.
set local "request.jwt.claim.sub" = 'b2000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$ declare u jsonb; begin
  u := public.usage_summary('c2000000-0000-0000-0000-000000000001', public.business_today() - 1, public.business_today());
  if (u->>'totalUsd')::numeric <> 0.0048 then raise exception 'FAIL usage total %', u; end if;
  update public.social_channels set ai_mode = 'auto', ai_instructions = 'Be brief';
  begin
    update public.social_channels set external_id = '999';
    raise exception 'FAIL channel identity changed';
  exception when sqlstate 'P0001' then null; end;
  raise notice 'PASS owner rules';
end $$;
reset role;
rollback;
