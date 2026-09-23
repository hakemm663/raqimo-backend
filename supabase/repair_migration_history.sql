-- ═════════════════════════════════════════════════════════════════════
-- ONE-TIME migration-history repair  (fixes the Supabase Preview check)
--
-- Run this ONCE in the Supabase SQL Editor (Raqimo project) — it runs with your
-- account, which is why it isn't run by the agent's tooling.
--
-- Why: the Supabase Preview check failed with "Remote migration versions not
-- found in local migrations directory." The production `schema_migrations`
-- history had drifted from the git migration files:
--   • the 20260918/19 migrations were recorded with real-clock timestamps
--     (e.g. 20260918202547) while the git files use round ones (20260918120000);
--   • three applied migrations (reconcile_live_schema, fcm_token,
--     delete_own_account) were missing from history entirely;
--   • the contact/deletion/logo migrations were applied out-of-band and recorded
--     as 20260922233032/109/123 instead of the git 20260922000100/200/300.
--
-- This script is METADATA-ONLY (no schema or data change) and idempotent:
-- UPDATEs match by unique name; the INSERT uses ON CONFLICT DO NOTHING. After it
-- runs, `schema_migrations` exactly matches supabase/migrations/*.sql.
-- ═════════════════════════════════════════════════════════════════════

begin;

update supabase_migrations.schema_migrations set version='20260918120000' where name='invoice_events';
update supabase_migrations.schema_migrations set version='20260918130000' where name='invoice_events_realtime';
update supabase_migrations.schema_migrations set version='20260918140000' where name='payment_methods_installments';
update supabase_migrations.schema_migrations set version='20260918150000' where name='product_intelligence';
update supabase_migrations.schema_migrations set version='20260918160000' where name='notifications_fcm';
update supabase_migrations.schema_migrations set version='20260918170000' where name='public_invoice_business_id';
update supabase_migrations.schema_migrations set version='20260918180000' where name='cfo_fiscal';
update supabase_migrations.schema_migrations set version='20260918190000' where name='harden_functions';
update supabase_migrations.schema_migrations set version='20260919120000' where name='fix_paid_event_trigger_enum';
update supabase_migrations.schema_migrations set version='20260922000100' where name='contact_messages';
update supabase_migrations.schema_migrations set version='20260922000200' where name='account_deletion_requests';
update supabase_migrations.schema_migrations set version='20260922000300' where name='business_logo_storage';

insert into supabase_migrations.schema_migrations (version, name, statements) values
  ('20260909000100','reconcile_live_schema', array['-- history reconciled: applied prior to repair']),
  ('20260909000200','fcm_token',             array['-- history reconciled: applied prior to repair']),
  ('20260917000100','delete_own_account',    array['-- history reconciled: applied prior to repair'])
on conflict (version) do nothing;

-- Verify: this must list exactly the versions of the files in supabase/migrations/
select version, name from supabase_migrations.schema_migrations order by version;

commit;
