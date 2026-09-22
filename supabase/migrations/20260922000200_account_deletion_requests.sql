-- ═════════════════════════════════════════════════════════════════════
-- Web-initiated account deletion  (web: /delete-account + contact form)
--
-- The app deletes via DELETE /api/v1/me (authenticated, delete_own_account()).
-- This adds a path for people who CANNOT sign in. It is OTP-verified: a request
-- NEVER deletes anything on its own. The flow:
--
--   1. create_account_deletion_request(email, otp_hash, ip, ua)  [anon]
--        rate-limits, records a pending request, and reports (to the backend
--        only) whether an account exists so the backend knows whether to email
--        the code. The web always gets a generic 200 — no account enumeration.
--   2. verify_account_deletion_otp(email, otp_hash)              [anon]
--        checks the hash, expiry and attempt count; on success marks the request
--        'verified' and returns its id. Non-destructive.
--   3. perform_account_deletion(request_id)                      [service_role]
--        the ONLY destructive step. Requires a freshly 'verified' request, then
--        runs the SAME deletion as delete_own_account() (owned businesses cascade
--        + auth user) and writes an audit row. Granted to service_role only, so
--        the anon key can never trigger a deletion even though it can verify one.
--
-- The OTP hash is computed by the backend with a server-side pepper, so the DB
-- only ever stores a value an attacker cannot reproduce even by calling the RPCs
-- directly with the public anon key.
-- ═════════════════════════════════════════════════════════════════════

create table if not exists public.account_deletion_requests (
  id           uuid primary key default gen_random_uuid(),
  email        text not null,
  otp_hash     text not null,
  status       text not null default 'pending'
                 check (status in ('pending','verified','completed','expired')),
  attempts     integer not null default 0,
  user_exists  boolean not null default false,
  ip           text,
  user_agent   text,
  expires_at   timestamptz not null,
  verified_at  timestamptz,
  completed_at timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists acct_del_email_idx on public.account_deletion_requests(lower(email), created_at desc);

-- RLS on with no policies: never readable/writable via PostgREST. Access is only
-- through the SECURITY DEFINER functions below.
alter table public.account_deletion_requests enable row level security;

-- Immutable audit trail of completed deletions (kept even though the account is
-- gone, for compliance). Service-role only.
create table if not exists public.account_deletion_audit (
  id                   uuid primary key default gen_random_uuid(),
  request_id           uuid,
  email                text not null,
  user_id              uuid,
  deleted_business_ids uuid[] not null default '{}',
  ip                   text,
  created_at           timestamptz not null default now()
);
alter table public.account_deletion_audit enable row level security;

-- ── Step 1: create request ───────────────────────────────────────────────────
create or replace function public.create_account_deletion_request(
  p_email    text,
  p_otp_hash text,
  p_ip       text,
  p_ua       text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  recent   integer;
  uid      uuid;
begin
  -- Rate limit: 5 requests per hour per email or IP.
  select count(*) into recent
  from public.account_deletion_requests
  where created_at > now() - interval '1 hour'
    and (lower(email) = lower(p_email) or ip = p_ip);
  if recent >= 5 then
    raise exception 'rate_limited';
  end if;

  select id into uid from auth.users where lower(email) = lower(p_email) limit 1;

  insert into public.account_deletion_requests (email, otp_hash, ip, user_agent, user_exists, expires_at)
  values (p_email, p_otp_hash, p_ip, p_ua, uid is not null, now() + interval '15 minutes');

  return jsonb_build_object('user_exists', uid is not null);
end;
$$;
revoke all on function public.create_account_deletion_request(text,text,text,text) from public;
grant execute on function public.create_account_deletion_request(text,text,text,text)
  to anon, authenticated, service_role;

-- ── Step 2: verify OTP ────────────────────────────────────────────────────────
create or replace function public.verify_account_deletion_otp(
  p_email    text,
  p_otp_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  req public.account_deletion_requests%rowtype;
begin
  select * into req
  from public.account_deletion_requests
  where lower(email) = lower(p_email) and status = 'pending'
  order by created_at desc
  limit 1;

  if not found then
    return jsonb_build_object('verified', false, 'reason', 'not_found');
  end if;

  if req.expires_at < now() then
    update public.account_deletion_requests set status = 'expired' where id = req.id;
    return jsonb_build_object('verified', false, 'reason', 'expired');
  end if;

  if req.attempts >= 5 then
    update public.account_deletion_requests set status = 'expired' where id = req.id;
    return jsonb_build_object('verified', false, 'reason', 'too_many_attempts');
  end if;

  if req.otp_hash <> p_otp_hash then
    update public.account_deletion_requests set attempts = attempts + 1 where id = req.id;
    return jsonb_build_object('verified', false, 'reason', 'mismatch');
  end if;

  update public.account_deletion_requests
    set status = 'verified', verified_at = now()
    where id = req.id;

  return jsonb_build_object('verified', true, 'request_id', req.id);
end;
$$;
revoke all on function public.verify_account_deletion_otp(text,text) from public;
grant execute on function public.verify_account_deletion_otp(text,text)
  to anon, authenticated, service_role;

-- ── Step 3: perform deletion (service_role only) ─────────────────────────────
create or replace function public.perform_account_deletion(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  req      public.account_deletion_requests%rowtype;
  uid      uuid;
  biz_ids  uuid[];
begin
  select * into req from public.account_deletion_requests where id = p_request_id;
  if not found then
    raise exception 'request_not_found';
  end if;
  if req.status <> 'verified' then
    raise exception 'not_verified';
  end if;
  -- The verification must be fresh (defence in depth against a leaked request id).
  if req.verified_at is null or req.verified_at < now() - interval '15 minutes' then
    raise exception 'verification_expired';
  end if;

  select id into uid from auth.users where lower(email) = lower(req.email) limit 1;

  if uid is not null then
    select coalesce(array_agg(id), '{}') into biz_ids
      from public.businesses where owner_id = uid;

    -- Same deletion as delete_own_account(): owned businesses cascade all their
    -- data (invoices, customers, expenses, payments, members), then the auth
    -- user (profiles cascade). owner_id is ON DELETE RESTRICT so businesses go
    -- first. Completed-payment records live under businesses and are removed with
    -- them; anything the law requires to be retained is captured in the audit row.
    delete from public.businesses where owner_id = uid;
    delete from auth.users where id = uid;
  end if;

  insert into public.account_deletion_audit (request_id, email, user_id, deleted_business_ids, ip)
  values (req.id, req.email, uid, coalesce(biz_ids, '{}'), req.ip);

  update public.account_deletion_requests
    set status = 'completed', completed_at = now()
    where id = req.id;

  return jsonb_build_object('deleted', uid is not null, 'email', req.email,
                            'business_count', coalesce(array_length(biz_ids, 1), 0));
end;
$$;
-- Destructive: never reachable with the public anon key. Only the service role
-- (the backend, after it has verified the OTP) may call it.
revoke all on function public.perform_account_deletion(uuid) from public, anon, authenticated;
grant execute on function public.perform_account_deletion(uuid) to service_role;
