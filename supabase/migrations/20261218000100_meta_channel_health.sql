-- Raqimo Phase B2 — Meta connection health.
-- Problem: a channel whose Meta token expired or lost a permission kept showing as
-- "active" while every message failed, and nobody was warned before a token ran out.
-- Now the backend records each channel's health from a daily Graph probe and from
-- real send failures; owners/admins are told once when a channel breaks and once
-- before its token expires. Webhook subscription is tracked per channel, and the
-- WhatsApp two-step PIN set during Embedded Signup is kept encrypted with the token.

alter table public.social_channels add column if not exists last_error_code text;
alter table public.social_channels add column if not exists last_checked_at timestamptz;
alter table public.social_channels add column if not exists expiry_warned_at timestamptz;
alter table public.social_channels add column if not exists webhook_subscribed boolean;
do $$ begin
  alter table public.social_channels add constraint social_channels_error_code_chk
    check (last_error_code is null or last_error_code ~ '^[a-z_]{2,40}$');
exception when duplicate_object then null; end $$;
alter table public.social_channel_secrets add column if not exists pin_enc text;

-- Notification types for channel health.
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('invoice_viewed', 'payment_received', 'overdue_alert', 'installment_due', 'subscription_activated',
                  'account_health', 'invoice_created', 'overdue_digest', 'general',
                  'order_new', 'order_cancelled', 'delivery_assigned', 'delivery_delivered', 'delivery_failed',
                  'deliveries_stuck', 'task_assigned', 'task_done', 'tasks_due', 'deal_won', 'followup_assigned',
                  'followups_due', 'leave_requested', 'leave_approved', 'leave_rejected', 'leave_pending', 'stock_low',
                  'team_joined', 'task_mention', 'task_comment', 'conversation_assigned', 'inbox_sla_breached',
                  'channel_error', 'channel_token_expiring'));

create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low',
                                  'task_mention','task_comment','conversation_assigned','inbox_sla_breached',
                                  'channel_error','channel_token_expiring')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

-- Record one health result. A healthy probe restores an errored channel; a failure
-- moves it to "error" and tells owners/admins — only when the problem is new.
-- Disconnected channels are left alone. Returns the resulting status.
create or replace function public.social_channel_health(p_channel uuid, p_ok boolean, p_code text default null, p_message text default null)
returns text language plpgsql security definer set search_path = public as $$
declare ch public.social_channels; net text;
begin
  select * into ch from public.social_channels where id = p_channel for update;
  if not found or ch.status = 'disconnected' then return coalesce(ch.status, 'missing'); end if;
  if p_ok then
    update public.social_channels set status = 'active', last_error = null, last_error_code = null, last_checked_at = now()
     where id = p_channel;
    return 'active';
  end if;
  update public.social_channels
     set status = 'error', last_error = left(coalesce(p_message, 'Meta refused the connection.'), 300),
         last_error_code = coalesce(p_code, 'meta_error'), last_checked_at = now()
   where id = p_channel;
  if ch.status <> 'error' or ch.last_error_code is distinct from coalesce(p_code, 'meta_error') then
    net := case ch.platform when 'whatsapp' then 'WhatsApp' when 'instagram' then 'Instagram' else 'Messenger' end;
    perform public.os_notify_managers(ch.business_id, 'channel_error',
      net || ' stopped working: ' || ch.name, 'توقف ' || net || ' عن العمل: ' || ch.name,
      left(coalesce(p_message, 'Reconnect it in Social → Channels.'), 300),
      'أعد الربط من التواصل الاجتماعي ← القنوات.',
      jsonb_build_object('route', 'social_channels', 'entity_id', ch.id, 'action', 'reconnect_meta', 'reason', coalesce(p_code, 'meta_error')));
  end if;
  return 'error';
end $$;
revoke all on function public.social_channel_health(uuid, boolean, text, text) from public, anon, authenticated;
grant execute on function public.social_channel_health(uuid, boolean, text, text) to service_role;

-- Warn owners/admins once, 7 days before a channel token expires (WhatsApp channels
-- linked with a personal login; Embedded Signup and Page tokens don't expire).
create or replace function public.social_token_expiry_sweep()
returns int language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; days int;
begin
  for r in
    select c.*, s.token_expires_at as expires_at
      from public.social_channels c join public.social_channel_secrets s on s.channel_id = c.id
     where c.status = 'active' and s.token_expires_at is not null
       and s.token_expires_at < now() + interval '7 days' and c.expiry_warned_at is null
     for update of c skip locked
  loop
    days := greatest(0, ceil(extract(epoch from r.expires_at - now()) / 86400)::int);
    perform public.os_notify_managers(r.business_id, 'channel_token_expiring',
      r.name || ': Meta link expires in ' || days || ' day(s)', r.name || ': ينتهي ربط Meta خلال ' || days || ' يوم',
      'Reconnect Meta in Social → Channels to keep receiving messages.', 'أعد ربط Meta لتستمر في استقبال الرسائل.',
      jsonb_build_object('route', 'social_channels', 'entity_id', r.id, 'action', 'reconnect_meta', 'expires_at', r.expires_at));
    update public.social_channels set expiry_warned_at = now() where id = r.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.social_token_expiry_sweep() from public, anon, authenticated;
grant execute on function public.social_token_expiry_sweep() to service_role;

-- Health fields are Raqimo's: people (owner/admin) still edit only the AI settings.
create or replace function public.os_channel_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and (
     new.business_id <> old.business_id or new.platform <> old.platform or new.external_id <> old.external_id
     or new.page_id is distinct from old.page_id or new.waba_id is distinct from old.waba_id
     or new.status is distinct from old.status or new.last_error is distinct from old.last_error
     or new.last_error_code is distinct from old.last_error_code or new.last_checked_at is distinct from old.last_checked_at
     or new.expiry_warned_at is distinct from old.expiry_warned_at or new.webhook_subscribed is distinct from old.webhook_subscribed) then
    raise exception 'Channel identity is managed by Raqimo' using errcode = 'P0001', hint = 'channel_field_locked';
  end if;
  return new;
end $$;
