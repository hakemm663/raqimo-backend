-- Quick replies: sales and owners manage them, couriers can't see them, other businesses can't touch them.
\set ON_ERROR_STOP on
insert into auth.users (id, email) values
  ('b3000000-0000-0000-0000-000000000001', 'owner@qr.test'),
  ('b3000000-0000-0000-0000-000000000002', 'sales@qr.test'),
  ('b3000000-0000-0000-0000-000000000003', 'courier@qr.test'),
  ('b3000000-0000-0000-0000-000000000004', 'other@qr.test')
on conflict do nothing;
begin;
set local "request.jwt.claim.sub" = 'b3000000-0000-0000-0000-000000000001';
set local role authenticated;
insert into public.businesses (id, owner_id, name) values ('c3000000-0000-0000-0000-000000000001', 'b3000000-0000-0000-0000-000000000001', 'QR Co');
reset role;
insert into public.business_members (business_id, user_id, role) values
  ('c3000000-0000-0000-0000-000000000001', 'b3000000-0000-0000-0000-000000000002', 'sales'),
  ('c3000000-0000-0000-0000-000000000001', 'b3000000-0000-0000-0000-000000000003', 'courier');

set local "request.jwt.claim.sub" = 'b3000000-0000-0000-0000-000000000002';
set local role authenticated;
insert into public.social_quick_replies (business_id, shortcut, body) values ('c3000000-0000-0000-0000-000000000001', 'price', 'Our package is 3,000 EGP/month.');
do $$ begin
  if (select count(*) from public.social_quick_replies) <> 1 then raise exception 'sales should see 1 reply'; end if;
  begin
    insert into public.social_quick_replies (business_id, shortcut, body) values ('c3000000-0000-0000-0000-000000000001', 'price', 'dup');
    raise exception 'duplicate shortcut allowed';
  exception when unique_violation then null; end;
  begin
    insert into public.social_quick_replies (business_id, shortcut, body) values ('c3000000-0000-0000-0000-000000000001', 'Bad Shortcut!', 'x');
    raise exception 'bad shortcut allowed';
  exception when check_violation then null; end;
end $$;

set local "request.jwt.claim.sub" = 'b3000000-0000-0000-0000-000000000003';
do $$ begin
  if (select count(*) from public.social_quick_replies) <> 0 then raise exception 'courier must not see replies'; end if;
end $$;

set local "request.jwt.claim.sub" = 'b3000000-0000-0000-0000-000000000004';
do $$ begin
  begin
    insert into public.social_quick_replies (business_id, shortcut, body) values ('c3000000-0000-0000-0000-000000000001', 'hack', 'x');
    raise exception 'outsider insert allowed';
  exception when insufficient_privilege then null; end;
  if (select count(*) from public.social_quick_replies) <> 0 then raise exception 'outsider sees replies'; end if;
end $$;
rollback;
