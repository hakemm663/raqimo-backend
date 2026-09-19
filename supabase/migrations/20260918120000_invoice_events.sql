-- ═════════════════════════════════════════════════════════════════════
-- Invoice tracking events  (Intelligence Engine — Phase 1/2)
--
-- Append-only log of everything that happens to an invoice link after it
-- leaves the business: sent, delivered, opened, viewed, pdf downloaded, paid.
-- This is the backend the "live customer preview" is live against.
--
-- Owners READ their own events through RLS (is_business_member).
-- Anonymous public viewers WRITE a view/open event only through the
-- SECURITY DEFINER function log_invoice_event() — never a direct insert —
-- so RLS is never bypassed from TypeScript.
-- ═════════════════════════════════════════════════════════════════════

do $$ begin
  create type public.invoice_event_type as enum (
    'sent', 'delivered', 'link_opened', 'viewed', 'pdf_downloaded', 'paid'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.invoice_event_channel as enum (
    'whatsapp', 'email', 'sms', 'web', 'manual', 'system'
  );
exception when duplicate_object then null; end $$;

create table if not exists public.invoice_events (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  invoice_id  uuid not null references public.invoices(id) on delete cascade,
  type        public.invoice_event_type    not null,
  channel     public.invoice_event_channel not null default 'system',
  meta        jsonb,
  ip          inet,
  user_agent  text,
  created_at  timestamptz not null default now()
);

create index if not exists invoice_events_invoice_idx  on public.invoice_events(invoice_id, created_at desc);
create index if not exists invoice_events_business_idx on public.invoice_events(business_id, created_at desc);

alter table public.invoice_events enable row level security;

-- Owners/members read their own; inserts by members allowed (e.g. server logs
-- a 'sent' event on behalf of the owner via forUser()).
drop policy if exists invoice_events_read on public.invoice_events;
create policy invoice_events_read on public.invoice_events
  for select using (public.is_business_member(business_id));

drop policy if exists invoice_events_insert on public.invoice_events;
create policy invoice_events_insert on public.invoice_events
  for insert with check (public.is_business_member(business_id));

-- ─── Public logger (anon-safe) ────────────────────────────────────────
-- Resolves the invoice from its public share token so an unauthenticated
-- viewer can register an open/view without seeing any other business's data.
-- Only the customer-safe event types are permitted here.
create or replace function public.log_invoice_event(
  p_token   text,
  p_type    public.invoice_event_type,
  p_channel public.invoice_event_channel default 'web',
  p_meta    jsonb default null,
  p_ip      inet default null,
  p_ua      text default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice_id  uuid;
  v_business_id uuid;
begin
  if p_type not in ('link_opened', 'viewed', 'pdf_downloaded') then
    raise exception 'log_invoice_event: type % is not allowed from the public link', p_type;
  end if;

  select id, business_id into v_invoice_id, v_business_id
  from public.invoices
  where public_share_token = p_token and status not in ('draft', 'void');

  if v_invoice_id is null then
    return; -- unknown/inaccessible token: silently ignore, never leak existence
  end if;

  insert into public.invoice_events (business_id, invoice_id, type, channel, meta, ip, user_agent)
  values (v_business_id, v_invoice_id, p_type, coalesce(p_channel, 'web'), p_meta, p_ip, p_ua);
end;
$$;

revoke all on function public.log_invoice_event(text, public.invoice_event_type, public.invoice_event_channel, jsonb, inet, text) from public;
grant execute on function public.log_invoice_event(text, public.invoice_event_type, public.invoice_event_channel, jsonb, inet, text) to anon, authenticated;

-- ─── Auto-log 'paid' when a payment fully settles an invoice ───────────
-- Fires after the amount_paid/status trigger has run.
create or replace function public.log_invoice_paid_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- NB: use `is distinct from` (not coalesce(old.status,'')) — coalescing an
  -- invoice_status enum with '' forces '' to cast to the enum and errors.
  if new.status = 'paid' and old.status is distinct from 'paid' then
    insert into public.invoice_events (business_id, invoice_id, type, channel)
    values (new.business_id, new.id, 'paid', 'system');
  end if;
  return new;
end;
$$;

drop trigger if exists invoices_log_paid on public.invoices;
create trigger invoices_log_paid
  after update of status on public.invoices
  for each row execute function public.log_invoice_paid_event();
