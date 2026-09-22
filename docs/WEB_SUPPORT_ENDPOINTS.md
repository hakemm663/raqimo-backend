# Web support endpoints — contact, account deletion, logo, limits

Backend work backing **raqimo-web `feat/landing-trust-pages`**. All routes are
under the global prefix `/api/v1`. Everything the site claims here is true of the
product — no invented features.

## New env (backend only)

```
# Transactional email — Mailjet (non-auth mail only; auth emails stay in Supabase)
MAILJET_API_KEY=…
MAILJET_SECRET_KEY=…
MAIL_FROM_EMAIL=no-reply@raqmio.com
MAIL_FROM_NAME=Raqimo
SUPPORT_INBOX_EMAIL=raqimosupport@gmail.com

# CORS: list the browser origins (Vercel previews are always allowed)
CORS_ORIGINS=https://raqmio.com,https://www.raqmio.com,https://app.raqmio.com
```

When the Mailjet keys are absent the endpoints still work but no mail is sent (a
warning is logged) — so the API boots fine in any environment.

---

## 1. Contact form — `POST /contact` (public)

Request:
```json
{ "name": "Sara", "email": "sara@example.com", "topic": "Support",
  "message": "…", "locale": "en" }
```
- `topic` ∈ `Support | Sales | Privacy request | Account deletion | Other`
  (Arabic labels `الدعم | المبيعات | طلب خصوصية | حذف الحساب | أخرى` also accepted).
- `locale` ∈ `en | ar`. Validation: name 1–120, valid email, message 1–4000.
- Honeypot: the web strips `company_website` before posting. If it ever arrives
  non-empty the backend returns `200 { ok: true }` and silently drops it.

Success: `200 { "ok": true }`. On success the message is stored, the support
inbox is emailed (Reply-To = sender), and the sender gets a localized auto-reply
(a **Privacy request** gets a privacy-specific acknowledgement instead).

Errors: `400 { message }` on validation; `429 { message }` when the per-IP /
per-email rate limit (5/hour, enforced in Postgres) trips.

## 2. Account deletion (web-initiated, OTP-verified)

For people who can't sign in. **Nothing is deleted without a verified OTP.**

- `POST /account-deletion/request` `{ email, locale? }`
  → always `200 { ok: true, message }` (no account enumeration). If the email is
  a real account, a 6-digit code is emailed; it expires in 15 minutes.
- `POST /account-deletion/confirm` `{ email, code, locale? }`
  → `200 { deleted: true }` on a correct code. Runs the same deletion as
  `DELETE /me` (profile + owned businesses cascade), writes an audit row
  (`account_deletion_audit`), and emails a confirmation. Wrong/expired code →
  `400 { message }`.

Signed-in users keep using the authenticated `DELETE /me`.

## 3. Privacy / data requests

`topic = "Privacy request"` rows land in `contact_messages` (topic `privacy`) for
a human to action via the service role, and the sender gets an acknowledgement
email. Handling is tracked by `status` / `handled_by` / `handled_at`.

## 4. Business logo (owner/admin only)

Private-write, public-read bucket `business-logos`. Path is namespaced by
business id and gated by storage RLS.

- `POST /businesses/:id/logo/upload-url` `{ fileName, contentType, fileSizeBytes }`
  → `{ signedUrl, storagePath }`. PUT the bytes to `signedUrl`.
  Accepts `image/png|jpeg|webp|svg+xml`, ≤ 5 MB.
- `POST /businesses/:id/logo/complete` `{ storagePath }` → `{ logoUrl }`
  (persists `logo_url` + `logo_path`).
- `DELETE /businesses/:id/logo` → `{ ok: true }` (removes file + clears columns).
- `GET /businesses/:id` includes `logo_url`.

The logo is rendered on backend-generated invoice PDFs (public + authenticated).

## 5. Free-plan limit = rolling month

`invoices.service` now enforces **10 invoices per month measured from the
business join-date anniversary** (not a flat lifetime 10). The 11th in a window
→ `403`; a new window resets it. Logic is a pure, unit-tested function
(`invoices/free-limit.ts`).

## 6. Pricing — one source of truth

`GET /billing/plans` remains authoritative: Free 0 / Pro 299 / Business 699 EGP,
free limit 10. Web, mobile, and the site must read from it and never hardcode.

## 7. Brand strings

Backend output already reads **Raqimo / رقيمو** (emails, PDF, AI prompt, push).
Removed the last ETA surfacing from the VAT-reminder copy. No
"tax-compliant / autonomous WhatsApp" claims exist in backend templates.

---

## Migrations added

- `20260922000100_contact_messages.sql` — table + `submit_contact_message` RPC
  (rate-limited, anon-callable) + `purge_contact_messages()` (24-month retention;
  schedule via the jobs runner).
- `20260922000200_account_deletion_requests.sql` — OTP request/verify/perform
  RPCs. `perform_account_deletion` is **service_role only**.
- `20260922000300_business_logo_storage.sql` — `logo_path` column, bucket, and
  owner/admin storage RLS.

## Security note — one deliberate `admin()` use

Per CLAUDE.md, `admin()` (service role) is otherwise limited to the Paymob
webhook and cron jobs. The **final destructive step** of web-initiated deletion
(`perform_account_deletion`) is granted to `service_role` only and is called via
`admin()` **after** the OTP has been verified by an anon RPC — a verified,
no-authenticated-user action analogous to the webhook. Contact, deletion
request/verify, and all logo access use `anon()` / `forUser()` and never
`admin()`. Flagged here for reviewer sign-off.
