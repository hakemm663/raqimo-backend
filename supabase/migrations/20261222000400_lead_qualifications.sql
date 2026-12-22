-- Raqimo autonomous agent — 3/7: lead_qualifications.
-- Problem: the AI chatted with leads but kept nothing it learned — business type,
-- team size, needs, budget, timeline — and never said whether the lead fits.
-- One row per lead (a lead is a `customers` row; there is no leads table):
--   answers (key -> value), fit / fit_score, stage of the sales conversation,
--   next_action {type, question_key?, reason?}, missing_questions [key],
--   recommended_offer, plus the chat and deal it belongs to.
-- ADDITIVE ONLY. Idempotent. Never applied by the agent team — owner approves.
--
-- Access mirrors social_conversations: owner/admin/viewer/sales read,
-- owner/admin/sales write. Staff, accountants, couriers and cashiers do not see
-- sales conversations. The inbound-message AI path writes with the service role.

create table if not exists public.lead_qualifications (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  conversation_id uuid references public.social_conversations(id) on delete set null,
  deal_id uuid references public.deals(id) on delete set null,
  answers jsonb not null default '{}'::jsonb,
  fit text not null default 'unknown',
  fit_score int,
  stage text not null default 'new',
  next_action jsonb,
  missing_questions jsonb not null default '[]'::jsonb,
  recommended_offer text,
  source text not null default 'ai',
  updated_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists lead_qualifications_customer_uq on public.lead_qualifications (customer_id);
create index if not exists lead_qualifications_business_idx on public.lead_qualifications (business_id, stage, updated_at desc);
create index if not exists lead_qualifications_conversation_idx on public.lead_qualifications (conversation_id) where conversation_id is not null;
create index if not exists lead_qualifications_deal_idx on public.lead_qualifications (deal_id) where deal_id is not null;

do $$ begin
  alter table public.lead_qualifications add constraint lead_qualifications_fit_chk
    check (fit in ('fit','not_fit','unknown'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.lead_qualifications add constraint lead_qualifications_score_chk
    check (fit_score is null or fit_score between 0 and 100);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.lead_qualifications add constraint lead_qualifications_stage_chk
    check (stage in ('new','qualifying','qualified','ready_to_buy','not_fit','won','lost'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.lead_qualifications add constraint lead_qualifications_source_chk
    check (source in ('ai','manual'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.lead_qualifications add constraint lead_qualifications_answers_chk
    check (jsonb_typeof(answers) = 'object' and pg_column_size(answers) <= 32768);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.lead_qualifications add constraint lead_qualifications_text_chk
    check ((next_action is null or (jsonb_typeof(next_action) = 'object' and pg_column_size(next_action) <= 4096))
       and jsonb_typeof(missing_questions) = 'array' and jsonb_array_length(missing_questions) <= 50
       and (recommended_offer is null or length(recommended_offer) <= 500));
exception when duplicate_object then null; end $$;

-- Linked lead / chat / deal must be in the same business; stamp updated_at/by.
create or replace function public.os_lead_qualification_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not public.os_same_business('public.customers'::regclass, new.customer_id, new.business_id) then
    perform public.os_reject_cross_business('customer');
  end if;
  if not public.os_same_business('public.social_conversations'::regclass, new.conversation_id, new.business_id) then
    perform public.os_reject_cross_business('conversation');
  end if;
  if not public.os_same_business('public.deals'::regclass, new.deal_id, new.business_id) then
    perform public.os_reject_cross_business('deal');
  end if;
  if tg_op = 'UPDATE' then new.updated_at := now(); end if;
  if auth.uid() is not null then new.updated_by := auth.uid(); end if;
  return new;
end $$;
revoke all on function public.os_lead_qualification_guard() from public, anon, authenticated;

drop trigger if exists lead_qualifications_guard on public.lead_qualifications;
create trigger lead_qualifications_guard before insert or update on public.lead_qualifications
  for each row execute function public.os_lead_qualification_guard();

alter table public.lead_qualifications enable row level security;
drop policy if exists lead_qualifications_read on public.lead_qualifications;
create policy lead_qualifications_read on public.lead_qualifications for select to authenticated
  using (public.has_business_role(business_id, array['owner','admin','viewer','sales']));
drop policy if exists lead_qualifications_write on public.lead_qualifications;
create policy lead_qualifications_write on public.lead_qualifications for all to authenticated
  using (public.has_business_role(business_id, array['owner','admin','sales']))
  with check (public.has_business_role(business_id, array['owner','admin','sales']));

grant select, insert, update, delete on public.lead_qualifications to authenticated;
grant all on public.lead_qualifications to service_role;
revoke all on public.lead_qualifications from anon;

comment on table public.lead_qualifications is
  'What the AI salesperson learned about a lead (customers row): answers, fit, stage, next action. Upsert on conflict (customer_id).';
