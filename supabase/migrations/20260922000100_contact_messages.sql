-- ═════════════════════════════════════════════════════════════════════
-- Contact form + privacy/support routing  (web: feat/landing-trust-pages)
--
-- The marketing site posts to POST /api/v1/contact (public, unauthenticated,
-- proxied same-origin through Vercel). Submissions land here. Support and
-- privacy-request topics are actioned by a human reading this table via the
-- service role; there is no user-facing read path, so RLS exposes nothing.
--
-- The public write goes through a SECURITY DEFINER RPC — the same pattern the
-- public invoice endpoints use (log_invoice_event, public_invoice) — so the
-- backend never needs the service-role key on a public endpoint, and abuse
-- controls (per-IP / per-email rate limits) are enforced in the database where
-- they cannot be bypassed by a client hitting PostgREST directly.
-- ═════════════════════════════════════════════════════════════════════

create table if not exists public.contact_messages (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  email       text not null,
  -- Canonical English topic key (the backend normalises Arabic labels before
  -- storing). Kept as a checked text rather than an enum so adding a topic is a
  -- one-line change and never blocks an insert.
  topic       text not null check (topic in ('support','sales','privacy','account_deletion','other')),
  message     text not null,
  locale      text not null default 'en' check (locale in ('en','ar')),
  ip          text,
  user_agent  text,
  -- Handling workflow for privacy / support triage.
  status      text not null default 'new' check (status in ('new','in_progress','resolved')),
  handled_by  uuid references auth.users(id) on delete set null,
  handled_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists contact_messages_created_idx on public.contact_messages(created_at desc);
create index if not exists contact_messages_topic_idx   on public.contact_messages(topic, status);
create index if not exists contact_messages_email_idx   on public.contact_messages(lower(email), created_at desc);

-- RLS on, with NO policies: PostgREST clients (anon/authenticated) can neither
-- read nor write directly. All writes go through the RPC below; all reads happen
-- through the service role (which bypasses RLS) when a human triages a request.
alter table public.contact_messages enable row level security;

-- Retention: rows older than 24 months are purged by a scheduled job. This is
-- documented here; the job calls purge_contact_messages().
create or replace function public.purge_contact_messages()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted integer;
begin
  delete from public.contact_messages where created_at < now() - interval '24 months';
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;
revoke all on function public.purge_contact_messages() from public, anon, authenticated;
grant execute on function public.purge_contact_messages() to service_role;

-- ── Public submission RPC ────────────────────────────────────────────────────
-- Rate-limited insert callable by anon. Raises 'rate_limited' when the same IP
-- or email has submitted 5+ times in the last hour; the backend maps that to a
-- 429. Returns the new row id.
create or replace function public.submit_contact_message(
  p_name       text,
  p_email      text,
  p_topic      text,
  p_message    text,
  p_locale     text,
  p_ip         text,
  p_user_agent text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id   uuid;
  recent   integer;
begin
  if p_topic not in ('support','sales','privacy','account_deletion','other') then
    raise exception 'invalid_topic';
  end if;

  select count(*) into recent
  from public.contact_messages
  where created_at > now() - interval '1 hour'
    and (ip = p_ip or lower(email) = lower(p_email));
  if recent >= 5 then
    raise exception 'rate_limited';
  end if;

  insert into public.contact_messages (name, email, topic, message, locale, ip, user_agent)
  values (left(p_name, 120), p_email, p_topic, left(p_message, 4000), coalesce(p_locale, 'en'), p_ip, p_user_agent)
  returning id into new_id;

  return new_id;
end;
$$;

revoke all on function public.submit_contact_message(text,text,text,text,text,text,text) from public;
grant execute on function public.submit_contact_message(text,text,text,text,text,text,text)
  to anon, authenticated, service_role;
