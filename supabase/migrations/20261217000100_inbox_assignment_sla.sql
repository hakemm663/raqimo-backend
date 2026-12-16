-- Raqimo Phase B1 — Inbox assignment rules + response SLA.
-- Problem: every new WhatsApp/Messenger/Instagram chat landed unassigned, and nobody
-- knew which customers had been waiting too long. Now:
--   * social_assignment_rules: per business (default) or per channel — round_robin,
--     least_busy or fixed; prefer the customer's owner; skip people on leave;
--     optional SLA minutes.
--   * a new conversation (or a closed one the customer reopens) is assigned by the
--     database, whatever path created it.
--   * waiting_since = the customer's first unanswered message; cleared when a reply
--     is actually sent. Maintained by triggers, never by clients.
--   * social_sla_sweep() (every 5 min via /jobs/run-events) alerts the assignee —
--     or the managers if nobody is assigned — once per waiting period.
--   * social_inbox_stats(): open / unassigned / waiting / breached, per agent.

-- ── Notification types ──────────────────────────────────────────────────────
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type in ('invoice_viewed', 'payment_received', 'overdue_alert', 'installment_due', 'subscription_activated',
                  'account_health', 'invoice_created', 'overdue_digest', 'general',
                  'order_new', 'order_cancelled', 'delivery_assigned', 'delivery_delivered', 'delivery_failed',
                  'deliveries_stuck', 'task_assigned', 'task_done', 'tasks_due', 'deal_won', 'followup_assigned',
                  'followups_due', 'leave_requested', 'leave_approved', 'leave_rejected', 'leave_pending', 'stock_low',
                  'team_joined', 'task_mention', 'task_comment', 'conversation_assigned', 'inbox_sla_breached'));

create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low',
                                  'task_mention','task_comment','conversation_assigned','inbox_sla_breached')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

-- ── Conversation working fields ─────────────────────────────────────────────
alter table public.social_conversations add column if not exists waiting_since timestamptz;
alter table public.social_conversations add column if not exists last_outbound_at timestamptz;
alter table public.social_conversations add column if not exists sla_alerted_at timestamptz;
alter table public.social_conversations add column if not exists assigned_at timestamptz;
create index if not exists social_conversations_waiting_idx on public.social_conversations (business_id, waiting_since)
  where status = 'open' and waiting_since is not null;
create index if not exists social_conversations_assignee_idx on public.social_conversations (business_id, assigned_user_id, status);

-- Backfill: a conversation whose last inbound is newer than anything we sent is waiting.
update public.social_conversations c set
  last_outbound_at = o.at,
  waiting_since = case when c.status = 'open' and c.last_inbound_at is not null and (o.at is null or o.at < c.last_inbound_at)
                       then coalesce((select min(m.created_at) from public.social_messages m
                                       where m.conversation_id = c.id and m.direction = 'in'
                                         and (o.at is null or m.created_at > o.at)), c.last_inbound_at) end
from (select c2.id, (select max(m.created_at) from public.social_messages m
                      where m.conversation_id = c2.id and m.direction = 'out' and m.status in ('sent','delivered','read')) as at
        from public.social_conversations c2) o
where o.id = c.id and c.waiting_since is null and c.last_outbound_at is null;

-- People may change only working fields; waiting/SLA/assignment stamps belong to Raqimo.
-- (Writes made by Raqimo's own triggers run at trigger depth > 1 and pass.)
create or replace function public.os_conversation_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and pg_trigger_depth() <= 1 and (
     new.business_id <> old.business_id or new.channel_id <> old.channel_id or new.platform <> old.platform
     or new.external_user_id <> old.external_user_id or new.last_inbound_at is distinct from old.last_inbound_at
     or new.waiting_since is distinct from old.waiting_since or new.last_outbound_at is distinct from old.last_outbound_at
     or new.sla_alerted_at is distinct from old.sla_alerted_at) then
    raise exception 'These conversation fields are managed by Raqimo' using errcode = 'P0001', hint = 'conversation_field_locked';
  end if;
  if new.assigned_user_id is not null and new.assigned_user_id is distinct from old.assigned_user_id and not exists (
     select 1 from public.business_members m where m.business_id = new.business_id and m.user_id = new.assigned_user_id
        and m.role::text in ('owner','admin','sales')) then
    raise exception 'Assign the chat to someone who works the inbox (owner, admin or sales).' using errcode = 'P0001', hint = 'assignee_not_member';
  end if;
  if new.customer_id is not null and new.customer_id is distinct from old.customer_id
     and not public.os_same_business('public.customers'::regclass, new.customer_id, new.business_id) then
    perform public.os_reject_cross_business('customer');
  end if;
  if new.assigned_user_id is distinct from old.assigned_user_id then
    new.assigned_at := case when new.assigned_user_id is null then null else now() end;
  end if;
  return new;
end $$;

-- ── Assignment rules ────────────────────────────────────────────────────────
create table if not exists public.social_assignment_rules (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  channel_id uuid references public.social_channels(id) on delete cascade,  -- null = every channel without its own rule
  enabled boolean not null default true,
  strategy text not null default 'round_robin' check (strategy in ('round_robin','least_busy','fixed')),
  member_ids uuid[] not null default '{}' check (cardinality(member_ids) <= 50),
  prefer_customer_owner boolean not null default true,
  skip_on_leave boolean not null default true,
  sla_minutes int check (sla_minutes is null or sla_minutes between 5 and 1440),
  last_assigned_user_id uuid references auth.users(id) on delete set null,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists social_assignment_rules_scope_uq
  on public.social_assignment_rules (business_id, coalesce(channel_id, '00000000-0000-0000-0000-000000000000'::uuid));

create or replace function public.os_assignment_rule_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.channel_id is not null and not public.os_same_business('public.social_channels', new.channel_id, new.business_id) then
    perform public.os_reject_cross_business('channel');
  end if;
  new.member_ids := coalesce(array(select distinct m from unnest(new.member_ids) m), '{}');
  if exists (select 1 from unnest(new.member_ids) m where not exists (
      select 1 from public.business_members bm where bm.business_id = new.business_id and bm.user_id = m
         and bm.role::text in ('owner','admin','sales'))) then
    raise exception 'Only owners, admins and sales people can take chats.' using errcode = 'P0001', hint = 'assignee_not_member';
  end if;
  if new.enabled and cardinality(new.member_ids) = 0 then
    raise exception 'Pick at least one person to receive chats.' using errcode = 'P0001', hint = 'assignment_rule_empty';
  end if;
  if tg_op = 'UPDATE' then new.updated_at := now(); end if;
  return new;
end $$;
drop trigger if exists social_assignment_rules_guard on public.social_assignment_rules;
create trigger social_assignment_rules_guard before insert or update on public.social_assignment_rules
  for each row execute function public.os_assignment_rule_guard();

alter table public.social_assignment_rules enable row level security;
drop policy if exists social_assignment_rules_read on public.social_assignment_rules;
create policy social_assignment_rules_read on public.social_assignment_rules for select
  using (public.has_business_role(business_id, array['owner','admin','viewer','sales']));
drop policy if exists social_assignment_rules_write on public.social_assignment_rules;
create policy social_assignment_rules_write on public.social_assignment_rules for all
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));
grant select, insert, update, delete on public.social_assignment_rules to authenticated;
grant all on public.social_assignment_rules to service_role;
revoke all on public.social_assignment_rules from anon;

-- The rule that applies to a channel: its own, else the business default.
create or replace function public.os_inbox_rule(p_business uuid, p_channel uuid)
returns public.social_assignment_rules language sql stable security invoker set search_path = public as $$
  select r.* from public.social_assignment_rules r
   where r.business_id = p_business and r.enabled and (r.channel_id = p_channel or r.channel_id is null)
   order by (r.channel_id is null) limit 1;
$$;

-- Who should take this chat? null when no rule applies or nobody is available.
create or replace function public.os_pick_assignee(p_business uuid, p_channel uuid, p_customer uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare r public.social_assignment_rules; pool uuid[]; pick uuid; owner_id uuid; i int;
begin
  select * into r from public.os_inbox_rule(p_business, p_channel);
  if r.id is null then return null; end if;
  select * into r from public.social_assignment_rules where id = r.id for update;  -- serialise round-robin
  -- Available = still on the team in an inbox role, and not on approved leave today (if asked).
  pool := coalesce(array(
    select m from unnest(r.member_ids) with ordinality as x(m, ord)
     where exists (select 1 from public.business_members bm where bm.business_id = p_business and bm.user_id = m
                     and bm.role::text in ('owner','admin','sales'))
       and (not r.skip_on_leave or not exists (
             select 1 from public.leave_requests l where l.business_id = p_business and l.user_id = m
                and l.status = 'approved' and public.business_today() between l.start_date and l.end_date))
     order by ord), '{}');
  if cardinality(pool) = 0 then return null; end if;
  if r.prefer_customer_owner and p_customer is not null then
    select c.owner_user_id into owner_id from public.customers c where c.id = p_customer and c.business_id = p_business;
    if owner_id = any(pool) then pick := owner_id; end if;
  end if;
  if pick is null then
    if r.strategy = 'fixed' then
      pick := pool[1];
    elsif r.strategy = 'least_busy' then
      select m into pick from unnest(pool) with ordinality as x(m, ord)
       order by (select count(*) from public.social_conversations c
                  where c.business_id = p_business and c.assigned_user_id = m and c.status = 'open'), ord
       limit 1;
    else  -- round_robin: the next person after the last one, in the order the owner set
      i := array_position(pool, r.last_assigned_user_id);
      pick := pool[case when i is null or i >= cardinality(pool) then 1 else i + 1 end];
    end if;
  end if;
  update public.social_assignment_rules set last_assigned_user_id = pick where id = r.id;
  return pick;
end $$;
revoke all on function public.os_pick_assignee(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.os_inbox_rule(uuid, uuid) from public, anon;

-- New chat, or a closed chat the customer reopens: assign by rule if nobody has it.
create or replace function public.os_conversation_autoassign()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.assigned_user_id is null and new.status = 'open'
     and (tg_op = 'INSERT' or old.status = 'closed') then
    new.assigned_user_id := public.os_pick_assignee(new.business_id, new.channel_id, new.customer_id);
    if new.assigned_user_id is not null then new.assigned_at := now(); end if;
  end if;
  return new;
end $$;
drop trigger if exists social_conversations_autoassign on public.social_conversations;
create trigger social_conversations_autoassign before insert or update of status on public.social_conversations
  for each row execute function public.os_conversation_autoassign();

-- Someone (else) handed you a chat. (New chats are announced by the webhook push instead.)
create or replace function public.os_notify_conversation_assigned()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.assigned_user_id is not null and new.assigned_user_id is distinct from old.assigned_user_id then
    perform public.os_notify(new.assigned_user_id, new.business_id, 'conversation_assigned',
      'Chat assigned to you: ' || coalesce(new.display_name, 'customer'),
      'محادثة أُسندت إليك: ' || coalesce(new.display_name, 'عميل'),
      coalesce(left(new.last_message_preview, 200), ''), coalesce(left(new.last_message_preview, 200), ''),
      jsonb_build_object('route', 'inbox', 'entity_id', new.id, 'action', 'open_conversation'));
  end if;
  return new;
end $$;
drop trigger if exists social_conversations_assigned_notify on public.social_conversations;
create trigger social_conversations_assigned_notify after update on public.social_conversations
  for each row execute function public.os_notify_conversation_assigned();

-- ── Waiting since ───────────────────────────────────────────────────────────
create or replace function public.os_message_waiting()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.direction = 'in' and tg_op = 'INSERT' then
    update public.social_conversations set waiting_since = coalesce(waiting_since, new.created_at)
     where id = new.conversation_id;
  elsif new.direction = 'out' and new.status in ('sent','delivered','read')
        and (tg_op = 'INSERT' or old.status not in ('sent','delivered','read')) then
    update public.social_conversations
       set last_outbound_at = greatest(coalesce(last_outbound_at, new.created_at), new.created_at),
           waiting_since = case when waiting_since <= new.created_at then null else waiting_since end,  -- a newer customer message keeps it waiting
           sla_alerted_at = null
     where id = new.conversation_id;
  end if;
  return new;
end $$;
drop trigger if exists social_messages_waiting on public.social_messages;
create trigger social_messages_waiting after insert or update of status on public.social_messages
  for each row execute function public.os_message_waiting();

-- ── SLA sweep (service role, every 5 minutes) ───────────────────────────────
create or replace function public.social_sla_sweep()
returns int language plpgsql security definer set search_path = public as $$
declare c record; n int := 0; mins int; d jsonb;
begin
  for c in
    select cv.*, r.sla_minutes as sla
      from public.social_conversations cv
      cross join lateral public.os_inbox_rule(cv.business_id, cv.channel_id) r
     where cv.status = 'open' and cv.waiting_since is not null and cv.sla_alerted_at is null
       and r.sla_minutes is not null and cv.waiting_since < now() - make_interval(mins => r.sla_minutes)
     order by cv.waiting_since limit 500
     for update of cv skip locked
  loop
    mins := floor(extract(epoch from now() - c.waiting_since) / 60);
    d := jsonb_build_object('route', 'inbox', 'entity_id', c.id, 'action', 'open_conversation');
    if c.assigned_user_id is not null then
      perform public.os_notify(c.assigned_user_id, c.business_id, 'inbox_sla_breached',
        coalesce(c.display_name, 'A customer') || ' is waiting ' || mins || ' min',
        coalesce(c.display_name, 'عميل') || ' ينتظر منذ ' || mins || ' دقيقة',
        'Your reply target is ' || c.sla || ' min.', 'هدف الرد ' || c.sla || ' دقيقة.', d);
    else
      perform public.os_notify_managers(c.business_id, 'inbox_sla_breached',
        coalesce(c.display_name, 'A customer') || ' is waiting ' || mins || ' min (unassigned)',
        coalesce(c.display_name, 'عميل') || ' ينتظر منذ ' || mins || ' دقيقة (بدون مسؤول)',
        'Assign the chat or reply.', 'أسند المحادثة أو رد عليها.', d);
    end if;
    update public.social_conversations set sla_alerted_at = now() where id = c.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.social_sla_sweep() from public, anon, authenticated;
grant execute on function public.social_sla_sweep() to service_role;

-- ── Inbox stats (invoker: RLS decides) ──────────────────────────────────────
create or replace function public.social_inbox_stats(p_business uuid)
returns jsonb language sql stable security invoker set search_path = public as $$
  with cv as (
    select c.*, (select r.sla_minutes from public.os_inbox_rule(c.business_id, c.channel_id) r) as sla
      from public.social_conversations c where c.business_id = p_business and c.status = 'open'),
  w as (select *, sla is not null and waiting_since < now() - make_interval(mins => sla) as breached from cv)
  select jsonb_build_object(
    'open', (select count(*) from w),
    'unassigned', (select count(*) from w where assigned_user_id is null),
    'unread', (select count(*) from w where unread_count > 0),
    'waiting', (select count(*) from w where waiting_since is not null),
    'breached', (select count(*) from w where breached),
    'oldestWaitingSince', (select min(waiting_since) from w),
    'byAssignee', coalesce((select jsonb_agg(jsonb_build_object('userId', assigned_user_id, 'open', open, 'waiting', waiting,
                     'breached', breached, 'oldestWaitingSince', oldest) order by waiting desc)
                   from (select assigned_user_id, count(*) open, count(*) filter (where waiting_since is not null) waiting,
                                count(*) filter (where breached) breached, min(waiting_since) oldest
                           from w where assigned_user_id is not null group by 1) s), '[]'));
$$;
revoke all on function public.social_inbox_stats(uuid) from public, anon;
grant execute on function public.social_inbox_stats(uuid) to authenticated;
-- os_inbox_rule runs as the caller, so RLS on the rules applies inside the stats.
grant execute on function public.os_inbox_rule(uuid, uuid) to authenticated;
