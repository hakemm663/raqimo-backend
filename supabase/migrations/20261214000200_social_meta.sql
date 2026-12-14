-- Raqimo — Social inbox, Meta channels (WhatsApp / Messenger / Instagram),
-- publishing, Lead Ads and usage metering.
--
-- Secrets (page / WhatsApp / user tokens) live in *_secrets tables that have
-- RLS on and NO policies or grants: only the backend's service role reads them.
-- Webhook writes (inbound messages, delivery statuses, lead ads) come from the
-- HMAC-verified Meta webhook through the service role; people write through RLS.

-- ── Meta account link (one per business) ────────────────────────────────────
create table if not exists public.meta_accounts (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  meta_user_id text,
  meta_user_name text,
  scopes text[] not null default '{}',
  token_expires_at timestamptz,
  ad_accounts jsonb not null default '[]'::jsonb,
  connected_by uuid references auth.users(id) on delete set null,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.meta_account_secrets (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  user_token_enc text not null,
  updated_at timestamptz not null default now()
);

-- ── Channels ────────────────────────────────────────────────────────────────
create table if not exists public.social_channels (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  platform text not null check (platform in ('whatsapp','messenger','instagram')),
  external_id text not null,          -- WhatsApp phone_number_id · Page id · Instagram account id
  page_id text,                       -- Page that sends for Messenger / Instagram
  waba_id text,                       -- WhatsApp Business Account
  name text not null,
  handle text,                        -- +20 1xx… · @username · page name
  picture_url text,
  status text not null default 'active' check (status in ('active','disconnected','error')),
  last_error text,
  ai_mode text not null default 'suggest' check (ai_mode in ('off','suggest','auto')),
  ai_instructions text check (ai_instructions is null or length(ai_instructions) <= 2000),
  connected_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (platform, external_id)      -- a number / page / account belongs to one business
);
create index if not exists social_channels_business_idx on public.social_channels (business_id);

create table if not exists public.social_channel_secrets (
  channel_id uuid primary key references public.social_channels(id) on delete cascade,
  access_token_enc text not null,
  token_expires_at timestamptz,
  updated_at timestamptz not null default now()
);

-- ── Conversations + messages ────────────────────────────────────────────────
create table if not exists public.social_conversations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  channel_id uuid not null references public.social_channels(id) on delete cascade,
  platform text not null check (platform in ('whatsapp','messenger','instagram')),
  external_user_id text not null,     -- wa_id · PSID · IGSID
  customer_id uuid references public.customers(id) on delete set null,
  display_name text,
  status text not null default 'open' check (status in ('open','closed')),
  assigned_user_id uuid references auth.users(id) on delete set null,
  ai_paused boolean not null default false,
  ai_summary jsonb,                   -- last AI read of the chat: intent, interest, budget (suggestion only)
  unread_count int not null default 0 check (unread_count >= 0),
  last_message_at timestamptz,
  last_inbound_at timestamptz,        -- opens the 24h customer-service window
  last_message_preview text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (channel_id, external_user_id)
);
create index if not exists social_conversations_inbox_idx on public.social_conversations (business_id, status, last_message_at desc);

create table if not exists public.social_messages (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  conversation_id uuid not null references public.social_conversations(id) on delete cascade,
  direction text not null check (direction in ('in','out')),
  author text not null check (author in ('customer','agent','ai')),
  author_user_id uuid references auth.users(id) on delete set null,
  kind text not null default 'text' check (kind in ('text','image','audio','video','document','sticker','location','template','other')),
  body text check (body is null or length(body) <= 4096),
  media_url text,
  template_name text,
  external_id text,
  status text not null default 'received' check (status in ('received','pending_approval','queued','sent','delivered','read','failed','discarded')),
  error text,
  pricing_category text,
  billable boolean,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists social_messages_external_uq on public.social_messages (business_id, external_id) where external_id is not null;
create index if not exists social_messages_thread_idx on public.social_messages (conversation_id, created_at);

-- ── Publishing ──────────────────────────────────────────────────────────────
create table if not exists public.social_posts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  caption text check (caption is null or length(caption) <= 2200),
  media_url text check (media_url is null or media_url ~ '^https://'),
  link_url text check (link_url is null or link_url ~ '^https?://'),
  channel_ids uuid[] not null default '{}',
  results jsonb not null default '[]'::jsonb,   -- per channel: {channelId, platform, status, externalId, url, error}
  status text not null default 'draft' check (status in ('draft','scheduled','publishing','published','partly_failed','failed')),
  scheduled_at timestamptz,
  published_at timestamptz,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (caption is not null or media_url is not null)
);
create index if not exists social_posts_due_idx on public.social_posts (status, scheduled_at);

-- ── Usage metering (what Meta and the AI cost this business) ────────────────
create table if not exists public.usage_events (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  source text not null check (source in ('whatsapp','messenger','instagram','ai')),
  kind text not null,                 -- message · ai_reply · ai_suggest
  category text,                      -- marketing / utility / authentication / service · model name
  billable boolean not null default false,
  units int not null default 1,
  input_tokens int,
  output_tokens int,
  cost_usd numeric(12,6) not null default 0 check (cost_usd >= 0),
  ref_id text,
  occurred_at timestamptz not null default now()
);
create unique index if not exists usage_events_ref_uq on public.usage_events (business_id, source, kind, ref_id) where ref_id is not null;
create index if not exists usage_events_month_idx on public.usage_events (business_id, occurred_at);

-- ── Activity kinds for social replies ───────────────────────────────────────
alter table public.activities drop constraint if exists activities_kind_check;
alter table public.activities add constraint activities_kind_check
  check (kind in ('call','meeting','note','email','whatsapp','messenger','instagram','follow_up'));
create or replace function public.os_activity_touch_contact()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.customer_id is not null and new.kind in ('call','meeting','email','whatsapp','messenger','instagram')
     and new.done_at is not null and (tg_op = 'INSERT' or old.done_at is null) then
    update public.customers
       set last_contacted_at = new.done_at,
           lead_status = case when lifecycle_stage = 'lead' and lead_status = 'new' then 'contacted' else lead_status end
     where id = new.customer_id and business_id = new.business_id;
  end if;
  return new;
end $$;

-- ── RLS ─────────────────────────────────────────────────────────────────────
alter table public.meta_accounts enable row level security;
alter table public.meta_account_secrets enable row level security;
alter table public.social_channels enable row level security;
alter table public.social_channel_secrets enable row level security;
alter table public.social_conversations enable row level security;
alter table public.social_messages enable row level security;
alter table public.social_posts enable row level security;
alter table public.usage_events enable row level security;

revoke all on public.meta_account_secrets, public.social_channel_secrets from anon, authenticated;

drop policy if exists meta_accounts_read on public.meta_accounts;
create policy meta_accounts_read on public.meta_accounts for select
  using (public.has_business_role(business_id, array['owner','admin']));

drop policy if exists social_channels_read on public.social_channels;
create policy social_channels_read on public.social_channels for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales']));
drop policy if exists social_channels_manage on public.social_channels;
create policy social_channels_manage on public.social_channels for update
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

drop policy if exists social_conversations_read on public.social_conversations;
create policy social_conversations_read on public.social_conversations for select
  using (public.has_business_role(business_id, array['owner','admin','viewer','sales']));
drop policy if exists social_conversations_work on public.social_conversations;
create policy social_conversations_work on public.social_conversations for update
  using (public.has_business_role(business_id, array['owner','admin','sales']))
  with check (public.has_business_role(business_id, array['owner','admin','sales']));

drop policy if exists social_messages_read on public.social_messages;
create policy social_messages_read on public.social_messages for select
  using (public.has_business_role(business_id, array['owner','admin','viewer','sales']));
-- Agents write their own replies; inbound, AI and status rows come from the verified webhook.
drop policy if exists social_messages_agent_insert on public.social_messages;
create policy social_messages_agent_insert on public.social_messages for insert
  with check (public.has_business_role(business_id, array['owner','admin','sales'])
              and direction = 'out' and author = 'agent' and author_user_id = auth.uid());
drop policy if exists social_messages_agent_update on public.social_messages;
create policy social_messages_agent_update on public.social_messages for update
  using (public.has_business_role(business_id, array['owner','admin','sales']) and direction = 'out')
  with check (public.has_business_role(business_id, array['owner','admin','sales']) and direction = 'out');

drop policy if exists social_posts_read on public.social_posts;
create policy social_posts_read on public.social_posts for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales']));
drop policy if exists social_posts_write on public.social_posts;
create policy social_posts_write on public.social_posts for all
  using (public.has_business_role(business_id, array['owner','admin','sales']))
  with check (public.has_business_role(business_id, array['owner','admin','sales']));

drop policy if exists usage_events_read on public.usage_events;
create policy usage_events_read on public.usage_events for select
  using (public.has_business_role(business_id, array['owner','admin','accountant']));

grant select on public.meta_accounts, public.usage_events to authenticated;
grant select, update on public.social_channels, public.social_conversations to authenticated;
grant select, insert, update on public.social_messages to authenticated;
grant select, insert, update, delete on public.social_posts to authenticated;

-- Agents may only change working fields of a conversation, never its identity.
create or replace function public.os_conversation_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and (
     new.business_id <> old.business_id or new.channel_id <> old.channel_id or new.platform <> old.platform
     or new.external_user_id <> old.external_user_id or new.last_inbound_at is distinct from old.last_inbound_at) then
    raise exception 'These conversation fields are managed by Raqimo' using errcode = 'P0001', hint = 'conversation_field_locked';
  end if;
  if new.assigned_user_id is not null and new.assigned_user_id is distinct from old.assigned_user_id and not exists (
     select 1 from public.business_members m where m.business_id = new.business_id and m.user_id = new.assigned_user_id) then
    raise exception 'Assigned person is not on this team' using errcode = 'P0001', hint = 'assignee_not_member';
  end if;
  if new.customer_id is not null and new.customer_id is distinct from old.customer_id
     and not public.os_same_business('public.customers'::regclass, new.customer_id, new.business_id) then
    perform public.os_reject_cross_business('customer');
  end if;
  return new;
end $$;
drop trigger if exists social_conversations_guard on public.social_conversations;
create trigger social_conversations_guard before update on public.social_conversations
  for each row execute function public.os_conversation_guard();

-- Channels: owners change only the AI settings; identity comes from Meta.
create or replace function public.os_channel_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and (
     new.business_id <> old.business_id or new.platform <> old.platform or new.external_id <> old.external_id
     or new.page_id is distinct from old.page_id or new.waba_id is distinct from old.waba_id) then
    raise exception 'Channel identity is managed by Raqimo' using errcode = 'P0001', hint = 'channel_field_locked';
  end if;
  return new;
end $$;
drop trigger if exists social_channels_guard on public.social_channels;
create trigger social_channels_guard before update on public.social_channels
  for each row execute function public.os_channel_guard();

-- Agent replies must belong to a conversation of the same business.
create or replace function public.os_message_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.social_conversations c where c.id = new.conversation_id and c.business_id = new.business_id) then
    perform public.os_reject_cross_business('conversation');
  end if;
  return new;
end $$;
drop trigger if exists social_messages_guard on public.social_messages;
create trigger social_messages_guard before insert on public.social_messages
  for each row execute function public.os_message_guard();

do $$ declare t text; begin
  foreach t in array array['meta_accounts','social_channels','social_conversations','social_messages','social_posts'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_touch', t);
    execute format('create trigger %I before update on public.%I for each row execute function public.touch_updated_at()', t || '_touch', t);
  end loop;
end $$;

-- Usage summary for a month: counts + cost by source/category (USD, as Meta and the AI provider bill).
create or replace function public.usage_summary(p_business_id uuid, p_from date, p_to date)
returns jsonb language plpgsql stable security invoker set search_path = public as $$
declare r jsonb;
begin
  if not public.has_business_role(p_business_id, array['owner','admin','accountant']) then
    raise exception 'You do not have permission to view usage.' using errcode = '42501';
  end if;
  select jsonb_build_object(
    'from', p_from, 'to', p_to,
    'totalUsd', coalesce(sum(cost_usd), 0),
    'rows', coalesce(jsonb_agg(x order by x->>'source', x->>'category'), '[]'::jsonb)
  ) into r
  from (
    select jsonb_build_object('source', source, 'kind', kind, 'category', coalesce(category, ''),
             'count', sum(units), 'billable', sum(units) filter (where billable),
             'inputTokens', coalesce(sum(input_tokens), 0), 'outputTokens', coalesce(sum(output_tokens), 0),
             'costUsd', round(sum(cost_usd), 4)) x, sum(cost_usd) cost_usd
      from public.usage_events
     where business_id = p_business_id
       and occurred_at >= (p_from::timestamp at time zone 'Africa/Cairo')
       and occurred_at < ((p_to + 1)::timestamp at time zone 'Africa/Cairo')
     group by source, kind, coalesce(category, '')
  ) s;
  return r;
end $$;
revoke all on function public.usage_summary(uuid, date, date) from public, anon;
grant execute on function public.usage_summary(uuid, date, date) to authenticated;
