# Owner to-do (things only you can do)

## Migrations waiting for your approval (production `ylyxhzzwiyetkujwhflk`)
- [ ] `20261217000100_inbox_assignment_sla.sql` — Phase B1 (assignment rules, waiting/SLA
      fields + backfill, auto-assign triggers, SLA sweep, inbox stats). Tested locally
      (`supabase/tests/14_inbox_assignment_sla.sql`). Needs the API deploy too: the sweep runs
      from `/jobs/run-events` (already every 5 min in `.github/workflows/notifications-sweep.yml`).

## Applied
- 2026-12-15 `20261216000100_work_management.sql` (Phase A). After the API deploy, each
  business owner/admin runs `POST /work/import` once (the web can do it on first load).

## Known issues
- `supabase/tests/11_social_meta.sql` fails between 22:00 and 24:00 UTC: it compares
  UTC `current_date` with usage stored by Cairo date. Fix is in the test, not prod.
