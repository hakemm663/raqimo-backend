-- Runs Raqimo's events job every 5 minutes from the database (pg_cron + pg_net).
-- It sends plan notices, welcome emails, scheduled posts, inbox alerts and missed pushes.
--
-- Run once in Supabase > SQL Editor. First replace PASTE_CRON_SECRET_HERE with the
-- value of CRON_SECRET from Vercel (raqimo-backend > Settings > Environment Variables).
-- The secret is stored encrypted in Supabase Vault. Safe to run again.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
declare v_secret text := 'PASTE_CRON_SECRET_HERE'; v_id uuid;
begin
  if v_secret = 'PASTE_CRON_' || 'SECRET_HERE' or length(v_secret) < 16 then
    raise exception 'Replace PASTE_CRON_SECRET_HERE with the CRON_SECRET from Vercel first.';
  end if;
  select id into v_id from vault.secrets where name = 'raqimo_cron_secret';
  if v_id is null then perform vault.create_secret(v_secret, 'raqimo_cron_secret');
  else perform vault.update_secret(v_id, v_secret); end if;
end $$;

select cron.schedule('raqimo-events', '*/5 * * * *', $job$
  select net.http_post(
    url := 'https://api.raqmio.com/api/v1/jobs/run-events',
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Cron-Secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'raqimo_cron_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000)
$job$);

-- Six minutes later, this should show 200:
--   select status_code, left(content, 200), created from net._http_response order by created desc limit 3;
-- 403 means the secret does not match Vercel's.
