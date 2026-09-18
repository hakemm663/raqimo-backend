# Raqimo Web — Premium UI Refactor Brief (Intelligence Engine)

> **Written for:** Claude (Opus) acting as the `raqimo-web` front-end team.
> **Paste this as your master prompt.** It documents the REAL backend that shipped on `feat/raqimo-intelligence-engine` (verified against the live API). Build the UI to these exact contracts. Every endpoint below exists today.
> **Golden rule:** the web app talks to the **Raqimo REST API only** (never Supabase directly for data). The one exception is **Supabase Realtime** for live updates, using the signed-in user's JWT so RLS applies.

---

## 0. You are a team of six

| Role | Owns |
|------|------|
| **UX Lead** | Flows, information architecture, the "CFO for someone who knows nothing about accounting" principle. Nothing on screen uses accounting jargon unless it teaches it in one tap. |
| **UI / Design-System Engineer** | Premium visual language, tokens, dark/light, RTL (Arabic) + LTR (English), motion. |
| **Invoices & Payments Engineer** | Invoice list/detail, create flow (with cost-price field), the Mark-Paid card, installments. |
| **Live & Realtime Engineer** | The live customer-preview timeline, the notification bell, Supabase Realtime wiring, FCM web push. |
| **Intelligence & Dashboards Engineer** | Product insights, CFO dashboard (cash-flow, burn-rate), account-health onboarding — using the `dataviz` skill for every chart. |
| **Reviewer** | Accessibility, bilingual correctness, never leaking private fields (see §6), and that no screen calls Supabase for data. |

**Design principles (non-negotiable):** premium and calm; bilingual AR/EN with full RTL; charts follow the `dataviz` skill; the customer never sees anything internal (cost/margin); every "smart" number is explained in one plain sentence ("You'll collect ~EGP 3,700 in the next 30 days").

---

## 1. Global API contract
- Base URL: `${API_BASE}/api/v1`. Every business-scoped call sends **`Authorization: Bearer <supabase_jwt>`** and **`X-Business-Id: <uuid>`**.
- Errors are `{ statusCode, message }`. Money is computed server-side — never recompute totals in the browser.
- **Canonical shared-invoice URL: `${APP_PUBLIC_URL}/i/<share_token>`.** This is what customers open (no auth). Retire number-based links (see §7).

---

## 2. Invoices — list, create, send, share

### Create — `POST /invoices`
Body (do **not** send totals — Postgres computes them):
```jsonc
{
  "customerId": "uuid?",            // optional
  "status": "sent",                 // default 'sent' now; pass 'draft' only for save-for-later
  "currency": "EGP",
  "issueDate": "2026-09-18?",       // optional; server clamps future dates to today (Cairo)
  "dueDate": "2026-10-06?",
  "discountAmount": 0,
  "vatRate": 14,
  "notes": "…?",
  "items": [
    { "description": "Tech service", "quantity": 1, "unitPrice": 10000,
      "productId": "uuid?", "costPrice": 7000 }   // costPrice = PRIVATE original price
  ]
}
```
**UX for `costPrice`:** a subtle, optional field per line labelled *"Your cost / buying price — private, never shown to the customer. Helps Raqimo track your real profit."* Make it feel premium and smart, not like extra data entry. It powers product margin intelligence (§5). Never render it on the invoice preview or PDF.

**Draft UX fix:** new invoices are **live by default**. Only offer "Save as draft" as a secondary action. A draft shows a "Not sent yet" chip and a **Send** button.

### Send a draft — `POST /invoices/:id/send`
Flips draft→sent, returns `{ url, token, invoiceNumber, total, currency }`. Show the share sheet (WhatsApp / copy link) using `url`.

### Share link — `POST /invoices/:id/share`
Returns the same shape. Use for already-sent invoices. **Always link to `url` (the `/i/:token` form).**

### List / detail — `GET /invoices`, `GET /invoices/:id`
Full record incl. `public_share_token`, nested `customer`, `items`. Status chips: `draft | sent | partial | paid | overdue | void`.

### PDF — `GET /invoices/:id/pdf` (auth) and `GET /public/invoices/:token/pdf` (customer).

---

## 3. The Live Customer Preview (premium feature)

This is the headline. When an owner opens a sent invoice, show a **live activity timeline**.

### Initial load — `GET /invoices/:id/timeline`
`{ data: [{ id, type, channel, meta, created_at }] }`, newest first. Event `type`: `sent → delivered → link_opened → viewed → pdf_downloaded → paid`.

### Go live — Supabase Realtime
Subscribe to the `invoice_events` table filtered to this invoice, using the user's JWT (RLS scopes it to their business):
```js
supabase.channel('inv-'+invoiceId)
  .on('postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'invoice_events', filter: `invoice_id=eq.${invoiceId}` },
      (payload) => addToTimeline(payload.new))
  .subscribe();
```
Render as a vertical stepper that lights up in real time: **Sent → Delivered → Opened → Viewed → Paid**, with timestamps. When "Viewed" fires, animate it — this is the "aha" moment ("your customer is looking at it right now").

### Open-tracking pixel
Embed `${API_BASE}/api/v1/public/invoices/:token/pixel.gif` in the WhatsApp/email message body (backend logs `link_opened`). The public view page (`/i/:token`) already logs `viewed` server-side on load — you don't call anything for that.

---

## 4. Mark-Paid card + installments

### `POST /invoices/:id/pay`
```jsonc
{
  "amount": 2000,
  "method": "instapay",   // cash | instapay | mobile_wallet | bank_transfer | card | cheque | other
  "currency": "EGP?",
  "reference": "…?",
  "paidAt": "ISO?",
  "remainderDueDate": "2026-10-06?",   // only if partial: schedules the rest
  "remainderNote": "…?"
}
```
Returns `{ payment, invoice, remainder }`. Build the **Mark-Paid card** exactly to the founder's flow:
1. **How was it paid?** — method chips with icons (Cash, InstaPay, Mobile Wallet, Bank Transfer, Card).
2. **Full or partial?** — toggle. Full pre-fills the outstanding amount.
3. **Partial** → amount field + **"When will they pay the rest?"** date → shows a friendly summary: *"Paid 2,000 by InstaPay. Remaining 3,700 due 6 Oct — we'll remind you."*
On success, the invoice status updates (`partial`/`paid`) and the timeline gets a `paid` event.

### Installments list — `GET /installments?invoiceId=<uuid>`
`{ data: [{ id, invoice_id, seq, due_date, amount, status, note, invoice }] }` — status `pending | paid | overdue | cancelled`. Show scheduled remainders on the invoice and in a "Money coming in" view.

---

## 5. Product intelligence

### `GET /products/insights`
`{ totals:{products,sold,revenue}, bestSellers[], marginLeaders[], slowMovers[], missingCost[] }`. Each product row carries `times_sold, total_qty, total_revenue, last_sold_at, unit_margin, margin_pct`.

Build a **Products Intelligence** screen: "Your best sellers", "Highest margin", "Not selling lately", and a gentle nudge card for `missingCost` products (*"Add your cost for these to see real profit"*). Charts via `dataviz`. Products are auto-tracked from invoices — the user adds nothing.

Standard CRUD unchanged: `GET/POST/PATCH/DELETE /products` (create/update now accept `costPrice`).

---

## 6. CFO dashboard

- **Cash-flow forecast** — `GET /reports/cash-flow-forecast?days=90` → `{ expected_total, from_installments, from_open_invoices, overdue_amount }`. Headline card: *"You'll collect about EGP X in the next 90 days."*
- **Burn rate** — `GET /reports/burn-rate` → `{ monthly_revenue, monthly_expenses, monthly_net, burning, monthly_burn, runway_months, expected_inflow_90d }`. Show a calm gauge; only alarm when `burning` is true.
- **Fiscal settings** — `GET`/`PUT /reports/fiscal-settings` → `{ fiscal_year_start_month, monthly_budget, currency }`. Onboarding question: *"When does your business's financial year start?"*
- Existing reports to keep using: `summary`, `series`, `home-dashboard`, `receivables-aging`, `cash-flow`, `vat-summary`, `top-customers`, `expenses-by-category`, `dashboard`.

Every figure comes from the API. Present it as plain-language stories with one chart each — the user is a business owner, not an accountant.

---

## 7. Notifications + FCM web push

### In-app inbox (build a bell + panel)
- `GET /notifications` → `{ data:[{ id, type, title_en, title_ar, body_en, body_ar, data, read_at, created_at }], unread }`
- `PATCH /notifications/:id/read`, `PATCH /notifications/read-all`
- Live badge via Realtime on the `notifications` table (`filter: user_id=eq.<uid>`).
Types you'll style: `account_health, invoice_created, invoice_voided, invoice_viewed, payment_received, installment_due, overdue_alert, subscription_activated`.

### Web push (FCM)
1. Add Firebase web SDK + a **VAPID key** (Firebase console → Cloud Messaging → Web Push certificates).
2. Service worker `firebase-messaging-sw.js` for background messages.
3. On login/permission-grant, get the web token and register it:
   `POST /notifications/token { "fcmToken": "<token>", "platform": "web" }`.
4. On logout: `DELETE /notifications/token { "fcmToken": "<token>" }`.
Docs: https://firebase.google.com/docs/cloud-messaging/web/get-started

### Account-health onboarding
`GET /notifications/account-health` → `{ percent, completed, total, missing:[{ key, labelEn, labelAr }] }`. Build a **progress ring** on the home screen: *"Your account is 60% ready"* with the `missing` items as tappable to-dos. A welcome notification is sent automatically on business creation.

---

## 8. Screens to refactor / build (checklist)
1. **Invoice create** — live-by-default, private cost-price field, method-aware.
2. **Invoice detail** — live timeline stepper (Realtime), Mark-Paid card, installments, share to `/i/:token`.
3. **Public invoice page** (`/i/:token`) — premium customer view; **update the old `/pay/:number` route to resolve/redirect to `/i/:token`** (invoice numbers aren't globally unique — stop keying customer links on them).
4. **Notifications** — bell, panel, realtime badge, web push opt-in.
5. **Products Intelligence** — insights screen + cost nudges.
6. **CFO Dashboard** — cash-flow forecast, burn-rate, fiscal-year onboarding, storytelling KPI cards.
7. **Home** — account-health ring + smart summary.

## 9. Guardrails (Reviewer enforces)
- **Never** display `costPrice` / `unit_margin` / `margin_pct` on any customer-facing or shared surface. They are owner-only.
- No Supabase data reads from the browser — REST only; Realtime only for `invoice_events` and `notifications`, with the user JWT.
- Full RTL + Arabic; pick `title_ar/body_ar` when locale is `ar`.
- Charts follow `dataviz`; no jargon without a one-tap explanation.
