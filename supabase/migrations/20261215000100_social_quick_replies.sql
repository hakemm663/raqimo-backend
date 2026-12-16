-- Saved quick replies for the Social Inbox: the team types "/" and picks an answer
-- they reuse every day (prices, address, delivery times). One shortcut per business.
create table if not exists public.social_quick_replies (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  shortcut text not null check (shortcut ~ '^[a-z0-9_-]{1,30}$'),
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, shortcut)
);
create index if not exists social_quick_replies_business on public.social_quick_replies (business_id, shortcut);
alter table public.social_quick_replies enable row level security;

drop policy if exists social_quick_replies_read on public.social_quick_replies;
create policy social_quick_replies_read on public.social_quick_replies for select
  using (public.has_business_role(business_id, array['owner','admin','viewer','sales']));
drop policy if exists social_quick_replies_write on public.social_quick_replies;
create policy social_quick_replies_write on public.social_quick_replies for all
  using (public.has_business_role(business_id, array['owner','admin','sales']))
  with check (public.has_business_role(business_id, array['owner','admin','sales']));

grant select, insert, update, delete on public.social_quick_replies to authenticated;
