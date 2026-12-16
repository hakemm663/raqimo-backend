-- Lifecycle emails (welcome, daily trial countdown, trial ended) and the
-- "last active" stamp they use to decide whether a reminder is needed.
--
-- lifecycle_emails is a send log written only by the backend jobs (service
-- role): one row per business, kind and Cairo day, so a job that runs twice
-- never emails twice. Welcome and trial_ended go out once per business ever.

create table if not exists public.lifecycle_emails (
  id bigint generated always as identity primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  kind text not null check (kind in ('welcome', 'trial_day', 'trial_ended')),
  day_key date not null default ((now() at time zone 'Africa/Cairo')::date),
  sent_to text,
  created_at timestamptz not null default now(),
  unique (business_id, kind, day_key)
);
create unique index if not exists lifecycle_emails_once_uq
  on public.lifecycle_emails (business_id, kind) where kind in ('welcome', 'trial_ended');

alter table public.lifecycle_emails enable row level security;
-- No policies: only the service role (backend jobs) reads or writes it.

-- When each member last opened Raqimo (stamped by GET /workspace/context, at
-- most every 15 minutes). Drives "you haven't been back today" reminders.
alter table public.business_members add column if not exists last_active_at timestamptz;
