# Owner to-do (things only you can do)

## Migrations waiting for your approval (production `ylyxhzzwiyetkujwhflk`)
- [ ] `20261216000100_work_management.sql` — Phase A (tasks/projects fields, members,
      milestones, dependencies, comments, attachments + private `task-files` bucket,
      work RPCs, workspace import). Tested locally (`supabase/tests/13_work_management.sql`).
      After applying: each business owner/admin runs `POST /work/import` once (the web app
      can do it on first load of the Tasks pages).

## Known issues
- `supabase/tests/11_social_meta.sql` fails between 22:00 and 24:00 UTC: it compares
  UTC `current_date` with usage stored by Cairo date. Fix is in the test, not prod.
