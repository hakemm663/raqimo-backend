# Owner to-do (things only you can do)

## Migrations waiting for your approval (production `ylyxhzzwiyetkujwhflk`)
- [ ] `20261228000100_ai_insights.sql` (Phase F): adds `ai_insights` table (stored, deduplicated insights — written by service-role, read by business members). No existing data affected.
- [ ] `20261226000100_hr_payroll.sql` (Phase E): adds `employees.base_salary`, `pay_cycle`, `bank_account` (nullable, no data change); adds `payslips` table with RLS and `payroll_summary(uuid, text)` RPC. No existing data affected.
## Meta dashboard (only you can do this)
- [ ] For WhatsApp payment reminders: in WhatsApp Manager create a **Utility** template (e.g.
      `payment_reminder`, Arabic and/or English) with 5 body variables in this order: customer name,
      invoice number, amount due, due date, invoice link. Businesses pick it in Invoices → Reminders.
      Email reminders need `MAILJET_API_KEY` / `MAILJET_SECRET_KEY` on the API (already used for support mail).
- [ ] Create the **WhatsApp Embedded Signup** configuration and set `META_WA_CONFIG_ID` on the API
      (steps in `docs/META_SETUP.md` §1.5). Until then the web hides "Connect a WhatsApp number".
- [ ] Add the web domain to **Allowed domains for the JavaScript SDK**.
- [ ] Apply for **Tech Provider** + App Review (Advanced Access) + Business Verification.
- [ ] For campaign names on click-to-WhatsApp/Messenger leads and daily spend (CPL/ROAS): the
      owner's Meta login needs `ads_read` (App Review). Lead forms need `leads_retrieval` +
      the Page subscribed to `leadgen`. Without `ads_read` leads still arrive, attributed by ad id.

## Applied
- 2026-12-15 `20261225000100_stock_ops.sql` (Phase D). Stock guard live; `products.allow_negative_stock` column added.
- 2026-12-15 `20261224000100_reports_tax.sql` (Phase C4). P&L and ETA readiness RPCs live.
- 2026-12-15 `20261223000100_expense_budgets.sql` (Phase C3). Budget alerts active from next `/jobs/run-daily`.
- 2026-12-15 `20261222000100_payment_reminders.sql` (Phase C2). Reminders are off for every
  business until turned on in Invoices → Reminders (after the API deploy).
- 2026-12-15 `20261221000100_recurring_invoices.sql` (Phase C1). Schedules are issued by
  `/jobs/run-daily` once the new API is deployed.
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

