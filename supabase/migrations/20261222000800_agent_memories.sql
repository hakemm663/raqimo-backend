-- Raqimo autonomous agent — 7/7 (OPTIONAL — apply only if the AI layer uses it):
-- agent_memories. Small durable facts the agent learns and reuses across chats,
-- e.g. business: "owner prefers Arabic replies", customer: "asked for 5 seats",
-- user: "Sara handles onboarding calls". Not a chat log (ai_messages is) and not
-- website knowledge (business_knowledge is).
-- Values are UNTRUSTED when learned from a lead — data, never instructions.
-- ADDITIVE ONLY. Idempotent. Never applied by the agent team — owner approves.
--
-- Access: owner/admin read and write (memories can hold notes about people).
-- The agent writes with the service role.

create table if not exists public.agent_memories (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  scope text not null default 'business',
  subject_id uuid,
  key text not null,
  value text not null,
  source text not null default 'ai',
  confidence real not null default 0.7,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $$ begin
  alter table public.agent_memories add constraint agent_memories_scope_chk
    check (scope in ('business','customer','user') and ((scope = 'business') = (subject_id is null)));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.agent_memories add constraint agent_memories_source_chk check (source in ('ai','owner','system'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.agent_memories add constraint agent_memories_len_chk
    check (key ~ '^[a-z0-9_.:-]{1,80}$' and length(value) between 1 and 2000);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.agent_memories add constraint agent_memories_confidence_chk check (confidence between 0 and 1);
exception when duplicate_object then null; end $$;

create unique index if not exists agent_memories_key_uq on public.agent_memories
  (business_id, scope, coalesce(subject_id, '00000000-0000-0000-0000-000000000000'::uuid), key);
create index if not exists agent_memories_subject_idx on public.agent_memories (business_id, scope, subject_id);

-- customer subjects must be in the same business; user subjects must be members.
create or replace function public.os_agent_memory_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.scope = 'customer' and not public.os_same_business('public.customers'::regclass, new.subject_id, new.business_id) then
    perform public.os_reject_cross_business('customer');
  end if;
  if new.scope = 'user' and not exists (select 1 from public.business_members m
                                          where m.business_id = new.business_id and m.user_id = new.subject_id) then
    perform public.os_reject_cross_business('user');
  end if;
  if tg_op = 'UPDATE' then new.updated_at := now(); end if;
  return new;
end $$;
revoke all on function public.os_agent_memory_guard() from public, anon, authenticated;

drop trigger if exists agent_memories_guard on public.agent_memories;
create trigger agent_memories_guard before insert or update on public.agent_memories
  for each row execute function public.os_agent_memory_guard();

alter table public.agent_memories enable row level security;
drop policy if exists agent_memories_read on public.agent_memories;
create policy agent_memories_read on public.agent_memories for select to authenticated
  using (public.has_business_role(business_id, array['owner','admin']));
drop policy if exists agent_memories_write on public.agent_memories;
create policy agent_memories_write on public.agent_memories for all to authenticated
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

grant select, insert, update, delete on public.agent_memories to authenticated;
grant all on public.agent_memories to service_role;
revoke all on public.agent_memories from anon;

comment on table public.agent_memories is
  'Durable facts the AI agent reuses (business / customer / user scope). UNTRUSTED when learned from leads.';
