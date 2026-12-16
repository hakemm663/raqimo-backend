-- Phase H: Proposals / Quotations
-- Freelancers and agencies send a proposal before converting it to an invoice.
-- Lifecycle: draft → sent → accepted → converted
--                       → rejected
--            any non-converted → expired (application sets valid_until check)

-- ─── counters (mirrors invoice_counters) ──────────────────────────────────────
create table if not exists public.proposal_counters (
  business_id uuid not null references public.businesses(id) on delete cascade,
  year        int  not null,
  last_value  int  not null default 0,
  primary key (business_id, year)
);

-- ─── proposals ────────────────────────────────────────────────────────────────
create table if not exists public.proposals (
  id                   uuid        primary key default gen_random_uuid(),
  business_id          uuid        not null references public.businesses(id) on delete cascade,
  customer_id          uuid        references public.customers(id) on delete set null,
  deal_id              uuid        references public.deals(id) on delete set null,
  proposal_number      text        not null,
  title                text        not null check (char_length(title) <= 200),
  status               text        not null default 'draft'
                                   check (status in ('draft','sent','accepted','rejected','expired','converted')),
  currency             text        not null default 'EGP',
  line_items           jsonb       not null default '[]',
  subtotal             numeric(14,2) not null default 0,
  discount             numeric(14,2) not null default 0 check (discount >= 0),
  total                numeric(14,2) generated always as (subtotal - discount) stored,
  valid_until          date,
  notes                text        check (char_length(notes) <= 2000),
  sent_at              timestamptz,
  responded_at         timestamptz,
  converted_invoice_id uuid        references public.invoices(id) on delete set null,
  created_by           uuid        references auth.users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (business_id, proposal_number)
);

create index if not exists proposals_biz_created_idx on public.proposals (business_id, created_at desc);
create index if not exists proposals_biz_status_idx  on public.proposals (business_id, status);
create index if not exists proposals_customer_idx    on public.proposals (customer_id) where customer_id is not null;
create index if not exists proposals_deal_idx        on public.proposals (deal_id) where deal_id is not null;

-- ─── auto-numbering ───────────────────────────────────────────────────────────
create or replace function public.next_proposal_number(p_business_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_year int := extract(year from current_date)::int;
  v_next int;
begin
  insert into public.proposal_counters(business_id, year, last_value)
  values (p_business_id, v_year, 1)
  on conflict (business_id, year) do update
    set last_value = proposal_counters.last_value + 1
  returning last_value into v_next;
  return 'PRO-' || v_year || '-' || lpad(v_next::text, 4, '0');
end $$;

create or replace function public.assign_proposal_number()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.proposal_number is null or new.proposal_number = '' then
    new.proposal_number := public.next_proposal_number(new.business_id);
  end if;
  return new;
end $$;

drop trigger if exists proposals_assign_number on public.proposals;
create trigger proposals_assign_number
  before insert on public.proposals
  for each row execute function public.assign_proposal_number();

-- ─── before-row trigger: totals + status guard ────────────────────────────────
create or replace function public.proposals_before()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- Recompute subtotal from line_items JSONB
  new.subtotal := coalesce((
    select sum((item->>'quantity')::numeric * (item->>'unitPrice')::numeric)
    from jsonb_array_elements(new.line_items) as item
    where item->>'quantity' is not null and item->>'unitPrice' is not null
  ), 0);

  if tg_op = 'UPDATE' then
    -- Converted proposals are immutable
    if old.status = 'converted' then
      raise exception 'converted proposal is immutable' using errcode = 'P0001', hint = 'proposal_converted';
    end if;
    -- Can only convert an accepted proposal
    if new.status = 'converted' and old.status != 'accepted' then
      raise exception 'only accepted proposals can be converted to an invoice'
        using errcode = 'P0001', hint = 'proposal_not_accepted';
    end if;
    -- Can only accept/reject a sent proposal
    if new.status in ('accepted','rejected') and old.status != 'sent' then
      raise exception 'proposal must be in sent state to accept or reject'
        using errcode = 'P0001', hint = 'proposal_not_sent';
    end if;
    -- Can only send a draft proposal
    if new.status = 'sent' and old.status not in ('draft','sent') then
      raise exception 'only draft proposals can be sent'
        using errcode = 'P0001', hint = 'proposal_send_invalid';
    end if;
  end if;

  new.updated_at := now();
  return new;
end $$;

drop trigger if exists proposals_before_trigger on public.proposals;
create trigger proposals_before_trigger
  before insert or update on public.proposals
  for each row execute function public.proposals_before();

-- ─── RLS ──────────────────────────────────────────────────────────────────────
alter table public.proposal_counters enable row level security;
alter table public.proposals         enable row level security;

-- proposal_counters: service-role only (counter writes happen inside SECURITY DEFINER functions)
-- proposals: members can read and write; role guards are enforced at the API layer
create policy proposals_read on public.proposals
  for select using (public.is_business_member(business_id));

create policy proposals_insert on public.proposals
  for insert with check (public.is_business_member(business_id));

create policy proposals_update on public.proposals
  for update using (public.is_business_member(business_id));

create policy proposals_delete on public.proposals
  for delete using (public.is_business_member(business_id));

-- ─── Grant next_proposal_number to anon/authenticated ─────────────────────────
grant execute on function public.next_proposal_number(uuid) to authenticated;
