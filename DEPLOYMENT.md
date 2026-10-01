# Deploying the Raqimo API to production (`api.raqmio.com`)

This backend is the single source of truth for the web dashboard and the
Flutter apps. It serves everything under the global prefix **`/api/v1`**.

- **Production base URL:** `https://api.raqmio.com/api/v1`
- **Health check:** `https://api.raqmio.com/api/v1/health`
- **Swagger UI:** `https://api.raqmio.com/api/v1/docs`
- **Paymob webhook:** `https://api.raqmio.com/api/v1/billing/webhook/paymob`
- **Web team sets:** `VITE_API_URL=https://api.raqmio.com/api/v1`

---

## Releasing `feat/production-completion` (do these in order)

1. **Apply the database migrations first** (they add the rules the new API
   relies on and close direct-PostgREST loopholes):
   ```
   supabase link --project-ref <ref>
   supabase db push        # applies 20261001000100, …000200, …000300
   ```
   Before pushing, run the schema tests locally:
   `PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=postgres ./supabase/tests/run.sh`
2. **Deploy this API immediately after** (minutes, not hours). The migration
   revokes anonymous access to the contact/deletion functions, which the old
   API called with the anon key — the new API calls them correctly.
3. Set the new environment variables: `CRON_SECRET`, `GROQ_VISION_MODEL`
   (and the optional Paymob URLs) — see the table below.
4. **Supabase dashboard → Authentication** (sign-in protection lives in
   Supabase Auth, which clients call directly — the API can't rate-limit it):
   - Rate limits: sign-in/sign-up ≤ 30 per 5 min per IP, OTP/password
     reset ≤ 5 per hour.
   - Attack protection → enable CAPTCHA (Cloudflare Turnstile) and add the
     site key to web/mobile when you enable it.
   - Password: minimum 8 characters, require letters and digits; enable
     leaked-password protection (HaveIBeenPwned) where your plan allows.
   - Email confirmation on; secure email change on.
5. Deploy web and mobile builds from their `feat/production-completion`
   branches.
6. Verify (section below) plus: open a shared invoice link in a private
   window → the owner gets an "opened" notification once; `GET /reports/home`
   numbers equal the web Home and the mobile Home.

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
