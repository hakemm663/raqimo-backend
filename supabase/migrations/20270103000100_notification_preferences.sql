-- What a person wants pushed to their devices, kept on the server so it applies on
-- every device and while the app is closed. The inbox always keeps everything.
-- { "muted": ["tasks", "customers"], "quiet": { "from": "22:00", "to": "08:00" } }
-- Additive and safe to run again. profiles_self (id = auth.uid()) already limits it to its owner.
alter table public.profiles add column if not exists notification_prefs jsonb not null default '{}'::jsonb;
alter table public.profiles drop constraint if exists profiles_notification_prefs_object;
alter table public.profiles add constraint profiles_notification_prefs_object
  check (jsonb_typeof(notification_prefs) = 'object' and pg_column_size(notification_prefs) < 2048);
notify pgrst, 'reload schema';
