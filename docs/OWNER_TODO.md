# Owner to-do (things only you can do)

## Migrations waiting for your approval (production `ylyxhzzwiyetkujwhflk`)
- [ ] `20261218000100_meta_channel_health.sql` — Phase B2 (channel health columns, PIN column,
      `social_channel_health` + `social_token_expiry_sweep`, health fields locked for users).
      Tested locally (`supabase/tests/15_meta_channel_health.sql`).

## Meta dashboard (only you can do this)
- [ ] Create the **WhatsApp Embedded Signup** configuration and set `META_WA_CONFIG_ID` on the API
      (steps in `docs/META_SETUP.md` §1.5). Until then the web hides "Connect a WhatsApp number".
- [ ] Add the web domain to **Allowed domains for the JavaScript SDK**.
- [ ] Apply for **Tech Provider** + App Review (Advanced Access) + Business Verification.

## Applied
- 2026-12-15 `20261217000100_inbox_assignment_sla.sql` (Phase B1). The SLA sweep only runs
  once the new API is deployed (`/jobs/run-events`, every 5 min). Until a business saves a
  rule in Social → Inbox settings, chats stay unassigned as before.
- 2026-12-15 `20261216000100_work_management.sql` (Phase A). After the API deploy, each
  business owner/admin runs `POST /work/import` once (the web can do it on first load).

