-- Raqimo autonomous agent — 1/7: business_profiles (docs/autonomous-agent/DB.md).
-- Problem: the AI had no idea what the business sells, who it sells to, or which
-- questions qualify a lead. One row per business now holds that "AI brief":
--   website_url, about, ideal_customer, qualifying_questions, sales_playbook,
--   ai_autonomy (suggest | approve | auto) and the website-learning status.
-- ADDITIVE ONLY. Idempotent. Never applied by the agent team — owner approves.
--
-- Access: every member may read (the brief drives their UI hints); owner/admin
-- write; only the OWNER may change ai_autonomy or sales_playbook.auto_send_payment_links
-- (they decide whether the AI may send messages / payment links on its own). The service role (backend jobs,
-- website crawler) bypasses RLS and the owner-only check (auth.uid() is null).

create table if not exists public.business_profiles (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  website_url text,
  about text,
  ideal_customer text,
  qualifying_questions jsonb not null default '[]'::jsonb,
  sales_playbook jsonb not null default '{}'::jsonb,
  ai_autonomy text not null default 'approve',
  knowledge_status text not null default 'idle',
  knowledge_error text,
  knowledge_pages int not null default 0,
  knowledge_updated_at timestamptz,
  updated_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $$ begin
  alter table public.business_profiles add constraint business_profiles_autonomy_chk
    check (ai_autonomy in ('suggest','approve','auto'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.business_profiles add constraint business_profiles_knowledge_status_chk
    check (knowledge_status in ('idle','learning','ready','failed'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.business_profiles add constraint business_profiles_website_chk
    check (website_url is null or (length(website_url) <= 2048 and website_url ~* '^https?://[^[:space:]]+$'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.business_profiles add constraint business_profiles_text_len_chk
    check ((about is null or length(about) <= 8000)
       and (ideal_customer is null or length(ideal_customer) <= 4000)
       and (knowledge_error is null or length(knowledge_error) <= 1000));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.business_profiles add constraint business_profiles_questions_chk
    check (jsonb_typeof(qualifying_questions) = 'array' and jsonb_array_length(qualifying_questions) <= 30);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.business_profiles add constraint business_profiles_playbook_chk
    check (jsonb_typeof(sales_playbook) = 'object' and pg_column_size(sales_playbook) <= 65536);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.business_profiles add constraint business_profiles_pages_chk
    check (knowledge_pages between 0 and 10000);
exception when duplicate_object then null; end $$;

-- updated_at + "only the owner turns the dial on autonomy".
create or replace function public.os_business_profile_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    if new.business_id <> old.business_id then
      raise exception 'A profile cannot move to another business.' using errcode = 'P0001', hint = 'cross_business_reference';
    end if;
    new.updated_at := now();
  end if;
  -- sales_playbook.auto_send_payment_links lets the AI send payment links on its own in 'auto'.
  if auth.uid() is not null
     and (tg_op = 'INSERT' and (new.ai_autonomy <> 'approve' or new.sales_playbook ? 'auto_send_payment_links')
          or tg_op = 'UPDATE' and (new.ai_autonomy is distinct from old.ai_autonomy
               or new.sales_playbook -> 'auto_send_payment_links' is distinct from old.sales_playbook -> 'auto_send_payment_links'))
     and not public.has_business_role(new.business_id, array['owner']) then
    raise exception 'Only the business owner can change how much the AI may do on its own.'
      using errcode = 'P0001', hint = 'ai_autonomy_owner_only';
  end if;
  if auth.uid() is not null then new.updated_by := auth.uid(); end if;
  return new;
end $$;
revoke all on function public.os_business_profile_guard() from public, anon, authenticated;

drop trigger if exists business_profiles_guard on public.business_profiles;
create trigger business_profiles_guard before insert or update on public.business_profiles
  for each row execute function public.os_business_profile_guard();

alter table public.business_profiles enable row level security;
drop policy if exists business_profiles_read on public.business_profiles;
create policy business_profiles_read on public.business_profiles for select to authenticated
  using (public.is_business_member(business_id));
drop policy if exists business_profiles_write on public.business_profiles;
create policy business_profiles_write on public.business_profiles for all to authenticated
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

grant select, insert, update, delete on public.business_profiles to authenticated;
grant all on public.business_profiles to service_role;
revoke all on public.business_profiles from anon;

comment on table public.business_profiles is
  'One AI brief per business: what it sells, who to sell to, qualifying questions, playbook, autonomy, website-learning status.';
comment on column public.business_profiles.qualifying_questions is
  'JSON array of {key, question, required?} (plain strings tolerated). Shown to the AI salesperson.';
comment on column public.business_profiles.ai_autonomy is
  'suggest = AI only proposes; approve = writes need a human click; auto = AI may act (owner only can set).';
