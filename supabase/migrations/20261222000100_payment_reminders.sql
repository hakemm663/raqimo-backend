-- Phase C2 — Automatic payment reminders to customers (email + WhatsApp template).
--
--   invoice_reminder_settings   one row per business: on/off, days around the due date (-3 = 3 days before,
--                               0 = on the day, 7 = a week late), channels, WhatsApp number + approved template.
--   customers.payment_reminders opt a customer out.
--   invoice_reminders           the log: one row per (invoice, day, channel), so a reminder is never sent twice.
--   invoice_reminders_claim()   service role, from /jobs/run-daily: claims today's reminders (pending rows) and
--                               returns what the API needs to send them; missing email/phone → 'skipped'.

create table if not exists public.invoice_reminder_settings (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  enabled boolean not null default false,
  offsets int[] not null default '{-3,0,3,7,14}',
  channels text[] not null default '{email}',
  language text not null default 'ar' check (language in ('ar','en')),
  whatsapp_channel_id uuid references public.social_channels(id) on delete set null,
  whatsapp_template text check (whatsapp_template ~ '^[a-z0-9_]{1,200}$'),
  whatsapp_language text not null default 'ar' check (whatsapp_language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'),
  min_balance numeric not null default 0 check (min_balance >= 0),
  updated_by uuid default auth.uid() references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.invoice_reminder_settings enable row level security;
revoke all on public.invoice_reminder_settings from anon;
grant select, insert, update on public.invoice_reminder_settings to authenticated;
grant all on public.invoice_reminder_settings to service_role;
drop policy if exists invoice_reminder_settings_read on public.invoice_reminder_settings;
create policy invoice_reminder_settings_read on public.invoice_reminder_settings for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']));
drop policy if exists invoice_reminder_settings_write on public.invoice_reminder_settings;
create policy invoice_reminder_settings_write on public.invoice_reminder_settings for all
  using (public.has_business_role(business_id, array['owner','admin','accountant']))
  with check (public.has_business_role(business_id, array['owner','admin','accountant']));

create or replace function public.os_reminder_settings_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if cardinality(new.offsets) not between 1 and 8 or exists (select 1 from unnest(new.offsets) o where o not between -30 and 90)
     or (select count(distinct o) from unnest(new.offsets) o) <> cardinality(new.offsets) then
    raise exception 'Pick up to 8 different days between 30 days before and 90 days after the due date.'
      using errcode = 'P0001', hint = 'reminder_invalid_offsets';
  end if;
  if cardinality(new.channels) < 1 or not (new.channels <@ array['email','whatsapp']) then
    raise exception 'Pick email, WhatsApp or both.' using errcode = 'P0001', hint = 'reminder_invalid_channels';
  end if;
  if 'whatsapp' = any(new.channels) and (new.whatsapp_template is null or not exists (
       select 1 from public.social_channels c where c.id = new.whatsapp_channel_id and c.business_id = new.business_id and c.platform = 'whatsapp')) then
    raise exception 'Pick your WhatsApp number and an approved message template.' using errcode = 'P0001', hint = 'reminder_whatsapp_incomplete';
  end if;
  new.offsets := array(select o from unnest(new.offsets) o order by o);
  new.updated_at := now();
  if auth.uid() is not null then new.updated_by := auth.uid(); end if;
  return new;
end $$;
drop trigger if exists invoice_reminder_settings_guard on public.invoice_reminder_settings;
create trigger invoice_reminder_settings_guard before insert or update on public.invoice_reminder_settings
  for each row execute function public.os_reminder_settings_guard();

alter table public.customers add column if not exists payment_reminders boolean not null default true;

create table if not exists public.invoice_reminders (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  offset_days int not null,
  channel text not null check (channel in ('email','whatsapp')),
  status text not null default 'pending' check (status in ('pending','sent','failed','skipped')),
  recipient text,
  error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (invoice_id, offset_days, channel)
);
create index if not exists invoice_reminders_business_idx on public.invoice_reminders (business_id, created_at desc);
alter table public.invoice_reminders enable row level security;
revoke all on public.invoice_reminders from anon, authenticated;
grant select on public.invoice_reminders to authenticated;
grant all on public.invoice_reminders to service_role;
drop policy if exists invoice_reminders_read on public.invoice_reminders;
create policy invoice_reminders_read on public.invoice_reminders for select
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer']));

-- Today's reminders. Window of 2 days so a missed job run still sends; only the latest due day per
-- invoice, so a late run never sends two at once.
create or replace function public.invoice_reminders_claim(p_limit int default 500)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  today date := public.business_today();
  r record; ch text; v_to text; v_id uuid; out jsonb := '[]'::jsonb; n int := 0;
begin
  for r in
    select i.id invoice_id, i.business_id, i.invoice_number, i.total, i.amount_paid, i.currency::text currency, i.due_date,
           i.public_share_token, c.id customer_id, c.name customer_name, c.name_ar customer_name_ar, c.email, c.phone,
           b.name business_name, b.name_ar business_name_ar, b.email business_email,
           s.channels, s.language, s.whatsapp_channel_id, s.whatsapp_template, s.whatsapp_language,
           (select max(o) from unnest(s.offsets) o where i.due_date + o between today - 2 and today) off
      from public.invoices i
      join public.invoice_reminder_settings s on s.business_id = i.business_id and s.enabled
      join public.customers c on c.id = i.customer_id and c.payment_reminders
      join public.businesses b on b.id = i.business_id
     where i.status::text in ('sent','partial','overdue') and i.due_date is not null
       and i.due_date between today - 92 and today + 32
       and i.total - i.amount_paid > greatest(s.min_balance, 0)
  loop
    continue when r.off is null;
    foreach ch in array r.channels loop
      exit when n >= greatest(1, least(p_limit, 2000));
      v_to := case ch when 'email' then case when r.email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then lower(r.email) end
                      else public.os_phone_key(r.phone) end;
      insert into public.invoice_reminders (business_id, invoice_id, offset_days, channel, status, recipient, error)
      values (r.business_id, r.invoice_id, r.off, ch, case when v_to is null then 'skipped' else 'pending' end, v_to,
              case when v_to is null then case ch when 'email' then 'no_email' else 'no_phone' end end)
      on conflict (invoice_id, offset_days, channel) do nothing
      returning id into v_id;
      if v_id is not null and v_to is not null then
        out := out || jsonb_build_object('id', v_id, 'channel', ch, 'to', v_to, 'offsetDays', r.off,
          'businessId', r.business_id, 'invoiceId', r.invoice_id, 'invoiceNumber', r.invoice_number,
          'balance', r.total - r.amount_paid, 'currency', r.currency, 'dueDate', r.due_date, 'shareToken', r.public_share_token,
          'customerId', r.customer_id, 'customerName', case when r.language = 'ar' then coalesce(r.customer_name_ar, r.customer_name) else r.customer_name end,
          'businessName', case when r.language = 'ar' then coalesce(r.business_name_ar, r.business_name) else r.business_name end,
          'businessEmail', r.business_email, 'language', r.language,
          'whatsappChannelId', r.whatsapp_channel_id, 'whatsappTemplate', r.whatsapp_template, 'whatsappLanguage', r.whatsapp_language);
        n := n + 1;
      end if;
      v_id := null;
    end loop;
  end loop;
  return out;
end $$;
revoke all on function public.invoice_reminders_claim(int) from public, anon, authenticated;
grant execute on function public.invoice_reminders_claim(int) to service_role;
