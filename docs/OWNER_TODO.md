# Owner to-do (things only you can do)

## Migrations waiting for your approval (production `ylyxhzzwiyetkujwhflk`)
- [ ] `20261221000100_recurring_invoices.sql` (Phase C1): `recurring_invoices` table + guard,
      `invoices.recurring_id` / `recurring_period` (unique per period), `invoice_recurring_run()`,
      notification types `invoice_recurring_created` / `invoice_recurring_failed`. No data changes.

## Meta dashboard (only you can do this)
- [ ] Create the **WhatsApp Embedded Signup** configuration and set `META_WA_CONFIG_ID` on the API
      (steps in `docs/META_SETUP.md` §1.5). Until then the web hides "Connect a WhatsApp number".
- [ ] Add the web domain to **Allowed domains for the JavaScript SDK**.
- [ ] Apply for **Tech Provider** + App Review (Advanced Access) + Business Verification.
- [ ] For campaign names on click-to-WhatsApp/Messenger leads and daily spend (CPL/ROAS): the
      owner's Meta login needs `ads_read` (App Review). Lead forms need `leads_retrieval` +
      the Page subscribed to `leadgen`. Without `ads_read` leads still arrive, attributed by ad id.

## Applied
- 2026-12-15 `20261220000100_crm_scoring_alerts.sql` (Phase B4). Alerts and daily re-scoring
  start with the next API deploy (`/jobs/run-daily`).
- 2026-12-15 `20261219000100_lead_attribution.sql` (Phase B3). Deploy the API next: the
  Lead Ads webhook now writes `lead_touches`, and the daily job syncs ad spend.
- 2026-12-15 `20261218000100_meta_channel_health.sql` (Phase B2). The daily channel probe and
  `/social/whatsapp/embedded-signup` arrive with the next API deploy.
- 2026-12-15 `20261217000100_inbox_assignment_sla.sql` (Phase B1). The SLA sweep only runs
  once the new API is deployed (`/jobs/run-events`, every 5 min). Until a business saves a
  rule in Social → Inbox settings, chats stay unassigned as before.
- 2026-12-15 `20261216000100_work_management.sql` (Phase A). After the API deploy, each
  business owner/admin runs `POST /work/import` once (the web can do it on first load).

