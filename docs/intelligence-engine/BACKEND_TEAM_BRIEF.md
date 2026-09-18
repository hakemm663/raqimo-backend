# Raqimo Intelligence Engine — Backend Team Brief

> **Branch:** `feat/raqimo-intelligence-engine` → PR target `development`
> **Written for:** Claude (Opus) acting as the Raqimo backend engineering team, and for the founder reviewing scope.
> **This is the master prompt.** Paste it back to Claude Code to execute the branch. Every task here is grounded in the real code as it exists today (reviewed 2026-09-18). File paths and line numbers are real; verify they still match before editing.

---

## 0. How to use this brief (the "team")

You are not one engineer. For this branch you operate as a **team of six specialists**, each owning a lane. Work one lane at a time, in the phase order in §3. Before finishing any lane, run `npm run typecheck` and `npm run build` — both must be clean (CLAUDE.md rule).

| Role | Owns | Lanes (this brief) |
|------|------|--------------------|
| **DB / Migrations Engineer** | `supabase/migrations/*`, triggers, RPCs, RLS | date fix, status flow, tracking events, payment methods, product cost, CFO views |
| **Invoices Engineer** | `src/modules/invoices/*`, `src/modules/public/*` | draft UX, share links, tracking, dates |
| **Payments Engineer** | `src/modules/payments/*` | mark-paid card, methods, installments, reminders |
| **Notifications Engineer** | `src/modules/notifications/*` | FCM (mobile + web), event fan-out, account-health |
| **Intelligence Engineer** | `src/modules/products/*`, `src/modules/reports/*`, `src/modules/ai/*` | product intelligence, CFO skills |
| **Reviewer** | all | enforces the guardrails in §1, writes the conventional PR |

### Non-negotiable guardrails (from `CLAUDE.md` — a violation fails review)
1. **Secrets stay server-side.** Never return/log `SUPABASE_SERVICE_ROLE_KEY`, `GROQ_API_KEY`, `PAYMOB_*`, `FIREBASE_PRIVATE_KEY`. Config from env only.
2. **`admin()` (service-role, bypasses RLS) is allowed in exactly two places:** the HMAC-verified Paymob webhook, and scheduled jobs with no user. Everything user-facing uses `SupabaseService.forUser(jwt)`. **Exception already in the code:** `NotificationsService` and `audit()` use `admin()` for writes to `profiles.fcm_token` / `audit_logs`; keep new FCM/notification writes consistent with that existing pattern, but never read another business's data through it.
3. **Financial totals are computed in Postgres** (triggers/views/RPC), never in TypeScript. This branch keeps that contract — all new money math is SQL.
4. **AI write actions** are stored as `pending` proposals, executed only after `POST /ai/confirm/:id`. Never write business data straight from `/ai/ask`.
5. **New endpoint = controller + service + DTO (class-validator)**, under global prefix `/api/v1`, scoped by `BusinessScopeGuard` (`x-business-id`) unless intentionally `@Public()`.
6. Keep `supabase/migrations/*` in sync with any schema a query depends on. New migrations use the timestamp naming already in use (`YYYYMMDDHHMMSS_desc.sql`).

---

## 1. Root-cause findings (verified in the code today)

These are the real defects behind the founder's numbered complaints. Fix the cause, not the symptom.

### F1 — New invoices are `draft`, so they have no public link (complaints #1, #2, #3)
- `invoices.service.ts:100` → `status: dto.status ?? 'draft'`; DB default is also `'draft'` (`20260908000100_core_schema.sql:217`).
- `invoices.service.ts:210-214` (`shareLink`) throws **"drafts have no public link"**, and `public_invoice` RPC filters `status NOT IN ('draft','void')`. So a freshly created invoice can never be shared → the link is dead by construction.

### F2 — The public route rejects every real share token (complaints #2, #3) — **hard bug**
- `public.controller.ts:8` validates the token with `UUID_RE` (8-4-4-4-12 **with dashes**).
- But `public_share_token` is generated as `encode(gen_random_bytes(18),'hex')` (`20260908000100_core_schema.sql:229`) = **36 hex chars, no dashes**. Proven: such a token fails `UUID_RE`.
- **Result:** even a `sent` invoice's `/api/v1/public/invoices/:token` returns `404 Invoice not found`. The public HTML/PDF endpoints are effectively broken for all tokens.

### F3 — URL scheme mismatch between web and backend (complaints #2, #3)
- Backend `shareLink` returns `${APP_PUBLIC_URL}/i/${public_share_token}` (`invoices.service.ts:216`).
- The founder's live link is `https://raqmio.com/pay/INV-2026-0006` — a **different path (`/pay`)** keyed on the **invoice number**, not the token.
- Invoice-number URLs are **sequential and guessable** → insecure (fails the "unique + secured per invoice" requirement). The 36-char random token is the correct secure key; the web app is pointing at the wrong scheme.

### F4 — No delivery/engagement tracking exists (complaint #4)
- `public_invoice` just returns data. Nothing records **sent / delivered / link-opened / viewed**. The "live customer preview" has no backend to be live against.

### F5 — Date is wrong by ~2 weeks (complaint #5)
- Server writes `issue_date` from `new Date().toISOString().slice(0,10)` (`invoices.service.ts:102`); DB default is `current_date`. Neither is off by 15 days on a correct clock — a ±1 day gap would be timezone, **15 days is a wrong clock or a bad client-sent `issueDate`**.
- **Action:** (a) make dates **server-authoritative** — ignore client `issueDate` unless an explicit `backdate` flag is set; (b) verify the deploy host + Supabase session timezone (`show timezone`, `select now(), current_date`); (c) pin the app to `Africa/Cairo` for display and store `timestamptz`/`date` in UTC. Confirm the actual clock before shipping — do not assume.

### F6 — Mark-Paid has a backend, but it's thin (complaint #7)
- `createPayment` (`payments.service.ts:29`) already supports partial payments and recomputes `amount_paid`/status via trigger. Good foundation.
- Gaps: `method` is free-text `MaxLength(40)` (no enum → "instapay/wallet/bank_transfer" not modelled), **no installment plan / remainder schedule**, no reminder on the remainder date, no "how paid" structured capture. "Button not working" is likely the web not calling `POST /api/v1/payments` — but the backend must first expose the richer contract below.

### F7 — FCM foundation is solid but partial (complaint #8)
- `notifications.service.ts` has firebase-admin wired, bilingual payloads, token-on-profile, auto-cleanup of dead tokens. **Founder has granted full Firebase access.**
- Gaps: **single token per user** (`profiles.fcm_token`) → no multi-device, **no web push / VAPID**, no event fan-out on invoice lifecycle, **no account-health/onboarding notification**, no persisted in-app notification feed.

### F8 — Products are a passive catalog (complaint #9)
- `products` + `invoice_items.product_id` exist, but nothing **auto-catalogs a product from an invoice line**, there is **no cost/original price** (so no margin), and no sales rollup. The "input original price, not shown on invoice, for intelligence" field does not exist.

### F9 — Reports exist; the CFO layer is shallow (complaint #10)
- `reports.controller.ts` already has: `summary`, `series`, `top-customers`, `expenses-by-category`, `receivables-aging`, `cash-flow`, `vat-summary`, `dashboard`, `home-dashboard`. Strong base to build the CFO skills on — extend, don't rebuild.

---

## 2. Data model additions (DB / Migrations Engineer)

One migration per lane, timestamp-named. All new tables get RLS scoped by `business_id` mirroring existing invoice/customer policies. All money math stays in SQL.

1. **`invoice_events`** — append-only tracking (F4). Columns: `id, business_id, invoice_id, type` (`sent | delivered | link_opened | viewed | pdf_downloaded | paid`), `channel` (`whatsapp | email | web | manual`), `meta jsonb`, `ip inet`, `user_agent text`, `created_at`. Index `(invoice_id, created_at)`. Powers the live preview; readable by the owner via RLS, writable by the public tracking endpoint via a `SECURITY DEFINER` RPC (so anon can log a view without RLS bypass in TS).
2. **`payment_method` enum** (F6): `cash | instapay | mobile_wallet | bank_transfer | card | cheque | other`. Migrate `payments.method text` → enum with a safe backfill.
3. **`installment_plans`** + **`installment_schedule`** (F6): plan holds `invoice_id, total, down_payment, remaining, status`; schedule holds `due_date, amount, status (pending|paid|overdue), paid_payment_id`. A trigger keeps `remaining` and links to `payments`. Remainder due dates feed reminders (F7).
4. **`products` additions** (F8): `cost_price numeric` (the "original price, not on invoice"), `default_qty_unit`, `times_sold int`, `total_revenue numeric`, `total_qty numeric`, `last_sold_at`. Add trigger `invoice_items_after_write` → upsert a product from the line (match by `product_id` or normalized description), increment sales rollups, and store margin = `unit_price - cost_price`.
5. **`device_tokens`** (F7): `(user_id, token, platform (android|ios|web), created_at, last_seen_at)` — replaces single `profiles.fcm_token` for multi-device + web push. Keep `profiles.fcm_token` written in parallel during migration, then read from `device_tokens`.
6. **`notifications` feed table** (F7): `id, business_id, user_id, type, title_en/ar, body_en/ar, data jsonb, read_at, created_at` — so the app has an in-app inbox, not just transient pushes.
7. **CFO views/RPCs** (F9): materialized/normal views for cash-flow forecast, burn rate, AR/AP aging with predicted collection dates, monthly close snapshots, budget vs actual. Add `fiscal_settings(business_id, fiscal_year_start_month)` so the user chooses when their finance year starts (complaint #10.10).

---

## 3. Execution phases (do in order)

### Phase 1 — Stop the bleeding (invoices + links + dates). Complaints #1, #2, #3, #5
- **F2 fix (do first, it's a one-liner with huge impact):** replace `UUID_RE` in `public.controller.ts` with a token matcher for the real format — `/^[a-f0-9]{24,64}$/i` — and accept both HTML and PDF routes. Add a fallback that also resolves UUID-style tokens if any legacy rows exist.
- **F1/draft UX:** default new invoices to `sent` when they have a customer + items, or introduce an explicit `finalize`/`send` action. Recommended: keep `draft` as a real "save for later" state but make the create flow default to `sent` and expose `POST /invoices/:id/send` that (a) flips status, (b) logs an `invoice_events` `sent` row, (c) returns the share link. `shareLink` should then always succeed for non-draft, non-void.
- **F3 URL contract:** standardize on `${APP_PUBLIC_URL}/i/:token` (token, not number). Add a backend redirect `GET /pay/:invoiceNumber` → 302 to the token URL **only when authenticated as the owner** (never expose number→token mapping publicly). Document the canonical URL for the web team. Deliver the exact URL contract in the WEB brief (§5).
- **F5 dates:** server-authoritative `issue_date`; verify host + DB timezone; add tests. Backfill/patch any already-wrong invoices with a documented one-off script (owner-approved).

### Phase 2 — Live invoice tracking (the premium feature). Complaints #4, #6
- Create `invoice_events` + `log_invoice_event` `SECURITY DEFINER` RPC.
- Public view endpoint logs `link_opened` + `viewed` (dedupe per session). Optional 1×1 tracking pixel for email/WhatsApp opens (`delivered`).
- `GET /invoices/:id/timeline` → the live activity feed (sent → delivered → opened → viewed → paid) for the owner's "live customer preview". Use Supabase Realtime on `invoice_events` so the web preview updates without polling.

### Phase 3 — Payments intelligence (mark-paid card + installments). Complaint #7
- `payment_method` enum + DTO (`@IsEnum`). Structured "how was this paid".
- `POST /invoices/:id/pay` convenience endpoint: `{ amount, method, reference, paidAt, installment?: { remainingDueDate } }`. Full payment → status `paid`; partial → create/attach an `installment_plan`, schedule the remainder, and (F7) queue a reminder push for `remainingDueDate`.
- Worked example to support: invoice 5700, customer pays 2000 by instapay now → record payment(method=instapay, amount=2000), remaining 3700 scheduled for 2026-10-06 → reminder fires that morning + on overdue.

### Phase 4 — FCM everywhere + event fan-out. Complaint #8
- `device_tokens` table + `POST /notifications/token` accepting `platform`; web push via VAPID (`firebase.google.com/docs/cloud-messaging/web/get-started`).
- Fan-out hooks on: account created (with **account-health %** — see below), invoice created / sent / viewed / paid / deleted-voided / overdue / upcoming-collection.
- **Account health notification:** on signup, compute completeness (business name, tax number, logo, bank/instapay/wallet, first customer, first product) → "Account 60% complete — add your tax number and a payment method." Persist to `notifications` feed + push.
- Persist every push to the `notifications` feed table for an in-app inbox.
- **On Flutter/web split:** the *server* work (this brief) is correct here. The *client* SDK registration (service worker for web, `firebase_messaging` for Flutter) belongs to the web/mobile agent teams — the WEB brief (§5) and a mobile brief will specify the client side. Backend just needs the tokens and sends the messages.

### Phase 5 — Product intelligence (the CFO's memory). Complaint #9
- `products` cost/rollup columns + `invoice_items` trigger to auto-catalog and accumulate sales.
- Invoice create DTO gains optional `costPrice` per line ("original price — not shown on invoice, for your intelligence"). Never render it on the public invoice/PDF.
- `GET /products/insights`: best sellers, margin leaders, slow movers, "what to improve", tied to live tracking from Phase 2.

### Phase 6 — CFO intelligence layer. Complaint #10 (extend `reports` + `ai`)
Build on the existing reports RPCs. Deliver as endpoints + AI narration (via `/ai`, respecting the pending-proposal rule for any write). Map each requested skill:
- Strategy/planning, **data storytelling**, KPIs, **FP&A**, financial modelling & forecasting → `reports` + `ai` narrated summaries ("your revenue is up 12%, but 40% is locked in receivables older than 30 days").
- Cash Flow Hub + forecasting + **burn-rate alerts** → cash-flow views + scheduled job that pushes a burn-rate warning.
- Pricing optimization + smart budgeting → margin data from Phase 5 + budget-vs-actual view.
- Receivables/payables intelligence + automated collection insights → extend `receivables-aging` with predicted pay dates from `invoice_events` behaviour.
- Month-end close with user-chosen fiscal start → `fiscal_settings` + close snapshots.
- BI dashboards → the reports feed the web charts; keep everything as clean JSON series the UI can chart (see `dataviz` conventions in the WEB brief).
- ESG / RPA / TMS are longer-horizon — scaffold tables + stubs, mark `Post-MVP`, don't block the PR.

---

## 4. Definition of done (Reviewer)
- `npm run typecheck` and `npm run build` clean.
- Every new endpoint: controller + service + class-validator DTO, correct guard, Swagger `@ApiOperation`.
- Every schema a query touches has a matching migration; RLS present and business-scoped.
- No secret leaked; no `admin()` in a user-facing read path.
- F2 (token regex) and F5 (dates) have a regression test.
- Conventional Commits; PR to `development` with a "conversational" description (what/why/screens of Swagger), following the attribution footer this repo uses.

## 5. The WEB / UI hand-off prompt (produced *after* this branch is built & tested)
Once the branch is merged, a second brief — `docs/intelligence-engine/WEB_TEAM_BRIEF.md` — will be generated for the `raqimo-web` Opus agents. It will translate every backend capability above into UX for a user who knows nothing about accounting: the live invoice preview screen, the mark-paid card with method + installment options, the notification inbox, product-intelligence cards, and CFO dashboards (using the `dataviz` skill for charts). It will ship the exact URL/endpoint contracts finalized in Phases 1–6 so web and backend never disagree again (the F3 lesson). **Do not write the WEB brief until the backend endpoints are real and tested** — it must document what exists, not what is planned.

---

## 6. Founder decisions (locked 2026-09-18)
1. **Sequencing:** **One big branch PR** — build all 6 phases in `feat/raqimo-intelligence-engine`, test, then a single conversational PR to `development`.
2. **Draft behaviour:** **Keep `draft` as an explicit "save for later".** New invoices default to `sent` (live link immediately); passing `status: 'draft'` still saves an unfinished one.
3. **Legacy `/pay/:number` links:** **Owner-only redirect to `/i/:token`.** New links use the secure token; the web `/pay` page resolves via an owner-authenticated path (invoice numbers are only unique per business, so no public number→invoice lookup is exposed).

## 7. Progress log — ALL PHASES DONE (backend). Migrations applied to Supabase project `ylyxhzzwiyetkujwhflk`; app boots, all routes mapped, typecheck+build clean.
- **Phase 1:** F2 token regex + F5 server-authoritative dates (Africa/Cairo, future clamp) + F1 default `sent` (draft preserved) + `POST /invoices/:id/send` + `GET /invoices/:id/timeline` + `invoice_events` + fixed PDF `business_id`/`discount`. *(mig 120000)*
- **Phase 2:** Realtime on `invoice_events` (live preview) + `GET /public/invoices/:token/pixel.gif` open-tracking + view/download logging + "customer viewed" push (deduped). *(mig 130000)*
- **Phase 3:** `payment_method` enum (data migrated) + `invoice_installments` + `mark_overdue_installments()` + `POST /invoices/:id/pay` (method + partial + scheduled remainder) + `GET /installments`. *(mig 140000)*
- **Phase 4:** `device_tokens` (multi-device + web push) + `notifications` feed (realtime) + rewritten `NotificationsService` (multicast, feed persistence, dead-token pruning) + `GET /notifications`, `PATCH :id/read`, `read-all` + `GET /notifications/account-health` + event fan-out (invoice created/voided/viewed/paid, account-created welcome). *(mig 160000)*
- **Phase 5:** `invoice_items.cost_price` + product cost/rollup columns + `recompute_product_stats` trigger (auto sales tracking, backfilled) + `GET /products/insights` (best sellers, margin leaders, slow movers, missing-cost). *(mig 150000)*
- **Phase 6:** `fiscal_settings` (user-chosen finance-year start) + `cashflow_forecast()` (SECURITY INVOKER, RLS-scoped) + `GET /reports/cash-flow-forecast`, `/burn-rate`, `/fiscal-settings` (GET/PUT) + `jobs` module (`POST /jobs/run-daily`, CRON_SECRET-guarded). *(mig 180000)*
- **Security:** hardened `cashflow_forecast` to INVOKER + revoked internal functions from anon/authenticated after a security-advisor review. *(mig 190000)*
- **Verified:** live smoke test — `public_invoice` resolves a real token and returns `business_id`; `log_invoice_event` writes a tracking row.

### What each numbered complaint got
1 draft UX ✓ · 2/3 links ✓ (token fix + secure `/i/:token`) · 4 live tracking ✓ (events+realtime+pixel+timeline) · 5 dates ✓ (DB clock was fine; client clamp) · 6 premium live preview ✓ · 7 mark-paid + methods + installments ✓ · 8 FCM + feed + account-health ✓ · 9 product intelligence ✓ · 10 CFO cash-flow/burn-rate/fiscal — core shipped; remaining "skills" (ESG/RPA/TMS, budgeting UI, deeper FP&A) are data-ready extensions for the web layer + AI narration.

### Still requires the founder / ops
- Set `FIREBASE_*` env in the deploy to turn push ON (feed works without it). Firebase access granted.
- Set `CRON_SECRET` + point a daily scheduler at `POST /api/v1/jobs/run-daily`.
- Web app must adopt the `/i/:token` link scheme and update the `/pay/:number` page (see WEB brief).
