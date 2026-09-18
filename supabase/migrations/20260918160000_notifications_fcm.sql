-- ═════════════════════════════════════════════════════════════════════
-- Notifications + FCM  (Intelligence Engine — Phase 4)
--
-- device_tokens: multiple devices per user AND web push (platform='web'),
--   replacing the single profiles.fcm_token (kept in sync for back-compat).
-- notifications: a persisted in-app inbox so a push that arrives while the app
--   is closed is never lost — the user sees it in their feed.
-- ═════════════════════════════════════════════════════════════════════

do $$ begin
  create type public.device_platform as enum ('android','ios','web');
exception when duplicate_object then null; end $$;

create table if not exists public.device_tokens (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  token      text not null unique,
  platform   public.device_platform not null default 'android',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists device_tokens_user_idx on public.device_tokens(user_id);

alter table public.device_tokens enable row level security;
drop policy if exists device_tokens_self on public.device_tokens;
create policy device_tokens_self on public.device_tokens
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

create table if not exists public.notifications (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid references public.businesses(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  type        text not null,
  title_en    text not null,
  title_ar    text not null,
  body_en     text not null,
  body_ar     text not null,
  data        jsonb,
  read_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists notifications_user_idx on public.notifications(user_id, created_at desc);

alter table public.notifications enable row level security;
drop policy if exists notifications_self_read on public.notifications;
create policy notifications_self_read on public.notifications
  for select using (user_id = auth.uid());
drop policy if exists notifications_self_update on public.notifications;
create policy notifications_self_update on public.notifications
  for update using (user_id = auth.uid()) with check (user_id = auth.uid());

do $$ begin
  alter publication supabase_realtime add table public.notifications;
exception when duplicate_object then null; end $$;
