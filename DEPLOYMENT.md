# Deploying the Raqimo API to production (`api.raqmio.com`)

This backend is the single source of truth for the web dashboard and the
Flutter apps. It serves everything under the global prefix **`/api/v1`**.

- **Production base URL:** `https://api.raqmio.com/api/v1`
- **Health check:** `https://api.raqmio.com/api/v1/health`
- **Swagger UI:** `https://api.raqmio.com/api/v1/docs`
- **Paymob webhook:** `https://api.raqmio.com/api/v1/billing/webhook/paymob`
- **Web team sets:** `VITE_API_URL=https://api.raqmio.com/api/v1`

---

## Releasing `feat/backend-production-ready` (do these in order)

> **Release order is: database migrations → API → clients.** The migrations add
> the RLS/guard rules, the canonical-KPI functions, the notification `type`
> CHECK, and the void-invoice data repair that the new API relies on. Ship them
> first, deploy the API within minutes (not hours), then release the clients.

### 0. ⚠️ One-time migration-history reconciliation (BEFORE the first `db push`)

Production's `schema_migrations` has drifted from the files in git (round vs
real-clock timestamps; `reconcile`/`fcm_token`/`delete_own_account` were applied
but never recorded), and this pass restructured the earliest migrations: the
superseded `001_*` / `20260908000100_*` / `20260908000200_*` files were renamed
to `_history_*` (so the CLI skips them) and replaced by one idempotent
`20260908000000_pre_raqimo_base.sql` whose objects already exist in prod. If you
run `supabase db push` without reconciling first, it will try to replay applied
migrations and fail.

Do this once, as the project owner, against production:

```
supabase link --project-ref <ref>
supabase migration list                       # inspect local-vs-remote drift first
# Reconcile per supabase/repair_migration_history.sql (review it — it is the
# source of truth for which remote rows to mark reverted/applied), then:
supabase migration repair --status reverted <ids-of-renamed-history-files>
supabase migration repair --status applied  20260908000000   # content already exists in prod
supabase migration list                       # confirm local == remote before pushing
```

Preferred: let **Supabase's GitHub integration** apply migrations to the preview
branch (on PR) and to production (on merge) — but the repair above must still be
done once on the production project so its history matches.

### 1. Apply the migrations

```
# Verify from scratch locally first (both must be clean):
supabase db reset                              # applies all migrations fresh
PATH="/opt/homebrew/opt/libpq/bin:$PATH" ./supabase/tests/run.sh
# Then, to production (or via the GitHub integration on merge):
supabase db push
```

New migrations in this release: `20261001000100` (hardening + canonical KPIs +
viewer-aware `log_invoice_event`), `…000200` (expense receipts), `…000300`
(reports consistency), `…000400` (advisor remediation, 8-type notification
CHECK, indexes), `…000500` (idempotent void-invoice repair — zeroes `amount_paid`
on void invoices, **keeps** payment rows).

### 2. Deploy this API immediately after

The migrations revoke anonymous access to definer functions and tighten RLS; the
old API would break on them, the new API calls them correctly. Set the new env
vars first — this release adds **`CHROMIUM_PACK_URL`** (optional since F-01: the
PDF renderer derives the pack from the installed `@sparticuz/chromium-min`; if set,
its version must match, e.g. `v158.0.1/chromium-v158.0.1-pack.x64.tar`) and optional **`ERROR_REPORTING_WEBHOOK_URL`** — see the table below.

### 3. Manual dashboard steps (not reproducible from the repo)

- **Vercel → Settings → Functions → Max Duration = `60`s** (the NestJS framework
  preset has no per-function source key in `vercel.json`; the 10s default times
  out Chromium cold-start + `page.pdf`).
- **Vercel → Settings → Node.js Version = `24.x`** to match `engines.node` (24.x,
  Vercel's current default) and clear the "Node.js Version Override" warning.
  `engines.node` overrides the project setting, so once this branch deploys the
  function runs on Node 24 regardless; align the dashboard to avoid the warning.
- **Supabase → Authentication**: rate limits (sign-in/sign-up ≤ 30 per 5 min per
  IP; OTP/reset ≤ 5/hr); Attack protection → CAPTCHA (Turnstile); password ≥ 8
  with letters+digits and **leaked-password protection (HaveIBeenPwned) ON**
  (advisor `auth_leaked_password_protection`); email confirmation on; secure
  email change on.

### 4. Release clients

Deploy the web and mobile builds. **Contract changes they must adopt are listed
in `docs/API_CONTRACT.md#changelog`** (cash-basis `collected`, `net_cash` relabel
with back-compat alias, `/invoices/:id/timeline` event-enum shape, notification
type set). The released mobile app keeps working on the v1 `/reports/home-dashboard`
shape, which is preserved.

### 5. Verify

Section below, plus: open a shared invoice link in a private window → the owner
gets an "opened" notification **once** and the owner's own preview is **not**
tracked; `GET /reports/home` numbers equal the web Home and the mobile Home;
`collection_rate` is `null` (not 0%) for a period with no invoices.

### Rollback

- **API:** redeploy the previous Vercel deployment (instant, no data change).
- **Migrations:** the schema changes are additive/idempotent; the only data
  change is `…000500` zeroing `amount_paid` on void invoices (payment rows kept,
  so it is auditable and re-runnable). There is no automatic down-migration —
  roll back by redeploying the previous API, which still reads the repaired data
  correctly. Do **not** attempt to un-zero void invoices.

---

## ⚠️ Read this before choosing a host

You asked for Vercel, and this repo deploys there zero-config (Vercel detects
`src/main.ts`). But be aware of the trade-offs — this is a stateful NestJS app:

| Requirement | On Vercel (serverless) | On Railway/Render (always-on Node) |
|---|---|---|
| "Run always" | ❌ scales to zero, cold-starts | ✅ genuinely always on |
| Invoice PDF (Puppeteer) | ⚠️ works via `@sparticuz/chromium`, but heavy + near limits | ✅ works out of the box |
| Function timeout | ⚠️ 60s max on Hobby; PDF cold render can be slow | ✅ no per-request cap |
| Subscription renewal jobs | ❌ needs external cron (Hobby: 1×/day, 2 jobs) | ✅ run a real scheduler |
| Cost | Free (Hobby) | ~$5/mo |

**Recommendation:** for a finance product that must be dependable, Railway or
Render is the better long-term home for this API. The Vercel path below is fully
wired and will work; the **Railway path** at the end is 5 minutes if you prefer
the sturdier option. You can move later without code changes — both run the same
`src/main.ts` entrypoint.

---

## Option A — Vercel (what you asked for)

### 1. Import the project
Vercel dashboard → **Add New… → Project** → **Import** the `hakemm663/raqimo-backend`
GitHub repo.

Configure the import screen:

| Field | Value |
|---|---|
| **Framework Preset** | **NestJS** (Vercel deploys it zero-config) |
| **Root Directory** | `./` (repo root) |
| **Build/Output/Install** | leave defaults — the NestJS builder handles them |
| **Production Branch** | `development` (or `main` once you merge — see step 5) |

Vercel's zero-config NestJS support detects `src/main.ts` (it imports
`@nestjs/core` and calls `app.listen`) and turns the whole app into ONE Function.
`vercel.json` pins the region to **dub1 (Dublin)** next to the Supabase
database in eu-west-1, raises the function timeout to 60s, bundles the
Chromium binary and invoice fonts for PDFs, and schedules the daily job
(`/api/v1/jobs/run-daily` at 04:00 UTC — overdue invoices, reminders, weekly
digest). The global `/api/v1` prefix comes from the app itself. (If you had earlier set the preset to "Other," switch
it back to **NestJS** in Settings → Build and Deployment.)

### 2. Environment variables
Project → **Settings → Environment Variables**. Add each below to **Production**
**and** **Preview** (so PR previews work too). 🔒 = secret, never commit.

| Variable | Value / where to get it | 🔒 |
|---|---|:--:|
| `NODE_ENV` | `production` | |
| `API_PREFIX` | `api/v1` | |
| `CORS_ORIGINS` | `https://raqmio.com,https://www.raqmio.com,https://app.raqmio.com` | |
| `APP_PUBLIC_URL` | `https://app.raqmio.com` | |
| `SUPABASE_URL` | Supabase → Settings → API → Project URL | |
| `SUPABASE_ANON_KEY` | Supabase → Settings → API → `anon` public key | |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Settings → API → `service_role` key | 🔒 |
| `SUPABASE_JWKS_URL` | *(optional)* auto-derived from `SUPABASE_URL` if omitted | |
| `GROQ_API_KEY` | console.groq.com → API Keys (omit to disable AI) | 🔒 |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` | |
| `PAYMOB_ENABLED` | `true` only once Paymob is live, else `false` | |
| `PAYMOB_BASE_URL` | `https://accept.paymob.com` | |
| `PAYMOB_SECRET_KEY` | Paymob dashboard | 🔒 |
| `PAYMOB_PUBLIC_KEY` | Paymob dashboard | |
| `PAYMOB_HMAC_SECRET` | Paymob dashboard (verifies the webhook) | 🔒 |
| `PAYMOB_CARD_INTEGRATION_ID` | Paymob dashboard | |
| `PAYMOB_INTENTION_PATH` | `/v1/intention/` (confirm in your Paymob docs) | |
| `PAYMOB_CHECKOUT_PATH` | `/unifiedcheckout/` (confirm in your Paymob docs) | |
| `FIREBASE_PROJECT_ID` | Firebase service-account JSON → `project_id` | |
| `FIREBASE_CLIENT_EMAIL` | Firebase service-account JSON → `client_email` | |
| `FIREBASE_PRIVATE_KEY` | Firebase service-account JSON → `private_key` — see note ↓ | 🔒 |
| `ETA_ENABLED` | `false` (not usable yet) | |
| `ETA_ENVIRONMENT` | `preprod` | |
| `ETA_CLIENT_ID` | ETA-issued (only if enabled) | |
| `ETA_CLIENT_SECRET` | ETA-issued (only if enabled) | 🔒 |
| `PUPPETEER_SKIP_DOWNLOAD` | `true` — stops the dev Puppeteer from downloading Chromium during the Vercel build | |
| `CHROMIUM_PACK_URL` | Optional. Leave unset (derived from the installed `@sparticuz/chromium-min`) or match its version exactly | |
| `CRON_SECRET` | any long random string — Vercel Cron sends it as `Authorization: Bearer …`; without it the daily job refuses to run | 🔒 |
| `GROQ_VISION_MODEL` | vision model for receipt scanning (default `qwen/qwen3.8-27b`; check console.groq.com/docs/models) | |
| `PAYMOB_REDIRECT_URL` | *(optional)* `https://app.raqmio.com/app?billing=done` — where the buyer returns after paying | |
| `PAYMOB_NOTIFICATION_URL` | *(optional)* `https://api.raqmio.com/api/v1/billing/webhook/paymob` — else the URL set on the Paymob integration is used | |

**`FIREBASE_PRIVATE_KEY` (multiline):** copy the `private_key` value **exactly**
as it appears in the service-account JSON — the single-line form that contains
literal `\n` sequences, e.g. `-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----\n`.
Paste that whole string as the value. The code converts `\n` back to real
newlines at runtime (`FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')`). Do **not**
wrap it in quotes.

> `PORT` is **not** needed on Vercel (the platform provides the listener). It is
> only needed on always-on hosts like Railway.

### 3. Deploy
Click **Deploy**. First build takes a few minutes. When it's green, test the
temporary Vercel URL:
```
curl https://<your-vercel-url>/api/v1/health   # expect HTTP 200 + JSON
```

### 4. Add the custom domain
Project → **Settings → Domains → Add** → enter `api.raqmio.com` → **Add**.

Vercel shows a DNS record to create. It is normally:

| Type | Name | Value |
|---|---|---|
| `CNAME` | `api` | `cname.vercel-dns.com` |

**Use whatever Vercel actually shows you** (it occasionally differs). Create it at
**GoDaddy → your `raqmio.com` domain → DNS → Add Record**:
- Type: `CNAME`
- Name: `api`
- Value: `cname.vercel-dns.com` (or Vercel's exact value)
- TTL: default (1 hour)

DNS can take a few minutes to an hour. Vercel auto-issues the TLS certificate
once it resolves; the domain flips to **Valid Configuration**.

### 5. Point production at the right branch
Settings → **Git** → set the **Production Branch**. Merge this PR into
`development` (or `main`) and set that as production so pushes auto-deploy.

---

## Option B — Railway (recommended for always-on + PDF)

1. [railway.app](https://railway.app) → **New Project → Deploy from GitHub repo** →
   pick `raqimo-backend`.
2. Railway auto-detects Node. Set:
   - **Build:** `npm run build`
   - **Start:** `npm run start:prod`
3. **Variables:** add the same list as above **plus** nothing special — Railway
   injects `PORT` automatically and `src/main.ts` reads it. You do **not** need
   `PUPPETEER_SKIP_DOWNLOAD` (full Puppeteer works here).
4. **Networking → Custom Domain →** add `api.raqmio.com`; Railway gives you a
   `CNAME` target to set at GoDaddy exactly as in step A.4.

No code changes are needed to switch — `src/main.ts` is the single entrypoint for
every host (local, Railway/Render, and Vercel).

---

## Verify (do this after DNS resolves)

```bash
# 1. Health — expect 200
curl -i https://api.raqmio.com/api/v1/health

# 2. CORS preflight from the web app — expect 204 + Access-Control-Allow-Origin
curl -i -X OPTIONS https://api.raqmio.com/api/v1/customers \
  -H "Origin: https://app.raqmio.com" \
  -H "Access-Control-Request-Method: GET" \
  -H "Access-Control-Request-Headers: authorization,x-business-id"
```

## Register the Paymob webhook
In the Paymob dashboard, set the transaction/processed callback to:
```
https://api.raqmio.com/api/v1/billing/webhook/paymob
```
It is public by design and verifies the HMAC before trusting any field.

## Hand-off to the web team
```
VITE_API_URL=https://api.raqmio.com/api/v1
```
