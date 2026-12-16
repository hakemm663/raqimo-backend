-- Meta channel health: error/restore transitions notify once, expiry warning once,
-- health fields locked for people, secrets (token + PIN) never readable by users.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('a6000000-0000-0000-0000-000000000001', 'owner@meta.test'),
  ('a6000000-0000-0000-0000-000000000002', 'sales@meta.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c6000000-0000-0000-0000-000000000001', 'a6000000-0000-0000-0000-000000000001', 'Meta Co');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('c6000000-0000-0000-0000-000000000001', 'a6000000-0000-0000-0000-000000000002', 'sales');
insert into public.social_channels (id, business_id, platform, external_id, name) values
  ('d6000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'whatsapp', '600111', 'Main line'),
  ('d6000000-0000-0000-0000-000000000002', 'c6000000-0000-0000-0000-000000000001', 'messenger', '600222', 'Page');
insert into public.social_channel_secrets (channel_id, access_token_enc, token_expires_at, pin_enc) values
  ('d6000000-0000-0000-0000-000000000001', 'v1:x', now() + interval '3 days', 'v1:pin'),
  ('d6000000-0000-0000-0000-000000000002', 'v1:y', null, null);

-- Service role (no user): failure → error + one notification; same failure again → no new one.
set local "request.jwt.claim.sub" = '';
do $$ begin
  if public.social_channel_health('d6000000-0000-0000-0000-000000000001', false, 'token_expired', 'The Meta connection expired.') <> 'error' then
    raise exception 'health did not mark error';
  end if;
  perform public.social_channel_health('d6000000-0000-0000-0000-000000000001', false, 'token_expired', 'The Meta connection expired.');
  if (select count(*) from public.notifications where type = 'channel_error') <> 1 then raise exception 'error notified more than once'; end if;
  if public.social_channel_health('d6000000-0000-0000-0000-000000000001', true) <> 'active' then
    raise exception 'healthy probe did not return active';
  end if;
  if exists (select 1 from public.social_channels where id = 'd6000000-0000-0000-0000-000000000001' and (last_error is not null or last_error_code is not null)) then
    raise exception 'healthy probe did not restore the channel';
  end if;
  -- Expiry: the WhatsApp token (3 days left) is warned once; the Page token never.
  if public.social_token_expiry_sweep() <> 1 then raise exception 'expiry should warn once'; end if;
  if public.social_token_expiry_sweep() <> 0 then raise exception 'expiry warned twice'; end if;
  -- A disconnected channel is left alone.
  update public.social_channels set status = 'disconnected' where id = 'd6000000-0000-0000-0000-000000000002';
  if public.social_channel_health('d6000000-0000-0000-0000-000000000002', false, 'token_expired', 'x') <> 'disconnected' then
    raise exception 'disconnected channel changed';
  end if;
end $$;

-- People: can't flip health fields, can't read secrets, can't call the health functions.
set local "request.jwt.claim.sub" = 'a6000000-0000-0000-0000-000000000001';
set local role authenticated;
do $$ begin
  begin
    update public.social_channels set status = 'active', last_error = null where id = 'd6000000-0000-0000-0000-000000000002';
    raise exception 'owner flipped channel status';
  exception when raise_exception then
    if sqlerrm not like '%managed by Raqimo%' then raise; end if;
  end;
  update public.social_channels set ai_mode = 'auto' where id = 'd6000000-0000-0000-0000-000000000001';
  begin
    perform 1 from public.social_channel_secrets;
    if found then raise exception 'owner reads channel secrets'; end if;
  exception when insufficient_privilege then null; end;
  begin
    perform public.social_channel_health('d6000000-0000-0000-0000-000000000001', true);
    raise exception 'user called the health function';
  exception when insufficient_privilege then null; end;
end $$;
rollback;
