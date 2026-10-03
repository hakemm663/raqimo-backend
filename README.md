# Raqimo API

NestJS backend serving both the Flutter app and the web app from one Supabase/Postgres database.

## What runs the money

Read this before changing anything financial.

**The database owns arithmetic.** `subtotal`, `vat_amount`, `total`, `amount_paid`, `status` and
`invoice_number` are all produced by Postgres triggers. The API sends line items; it never sends a
total. So a bug in this codebase, in the Flutter client, or in the AI layer cannot produce an
invoice whose numbers do not add up.

**The database owns access.** Every user-facing request builds a Supabase client carrying *that
user's* access token, so PostgREST runs each query under row level security. A mistake in a
controller returns nothing rather than another business's data. The service-role key — which
bypasses RLS — is reserved for requests with no user session to act as: the HMAC-verified Paymob
webhook and the scheduled daily job. A handful of other no-session paths (support intake, the
account-deletion flow, audit logging, and self-scoped notification writes) also use it; none of
them read another tenant's data, and the public invoice page reads only through a `SECURITY
DEFINER` RPC, never the service role. See `docs/AUDIT.md` §2 for the full `admin()` call-site audit.

**The AI never calculates and never writes.** It receives figures from `reports/*` and is
instructed to state only numbers present in that payload. Voice parsing returns a draft with
`requiresConfirmation: true`; creating the invoice is a separate, explicit call from the client.

## Setup

```bash
cp .env.example .env      # fill in Supabase URL + keys
npm install
npm run dev               # http://localhost:3000/api/v1
```

Apply the database schema first — from the repository root:

```bash
supabase link --project-ref YOUR-PROJECT-REF
supabase db push
```

Or paste `supabase/migrations/*.sql` into the Supabase dashboard SQL editor, in filename order.

Check it came up:

```bash
curl http://localhost:3000/api/v1/health
```

## Testing in Postman

Import `docs/raqimo-api.postman_collection.json`, then set three variables:

| variable | where it comes from |
|---|---|
| `baseUrl` | `http://localhost:3000/api/v1` |
| `accessToken` | sign in via Supabase Auth and copy `access_token` |
| `businessId` | run **Businesses → List mine**, copy an `id` |

Every business-scoped request sends `X-Business-Id`. There is no way to omit it and get another
business's rows.

## Endpoints

| area | routes |
|---|---|
| Health | `GET /health` |
| Businesses | `GET/POST /businesses`, `GET/PATCH /businesses/:id`, `GET /businesses/:id/members` |
| Customers | `GET/POST /customers`, `GET/PATCH/DELETE /customers/:id`, `GET /customers/:id/statement` |
| Invoices | `GET/POST /invoices`, `GET/PATCH/DELETE /invoices/:id`, `POST /invoices/:id/share` |
| Payments | `GET/POST /payments`, `DELETE /payments/:id` |
| Expenses | `GET/POST /expenses`, `DELETE /expenses/:id` |
| Reports | `/reports/summary`, `/series`, `/top-customers`, `/expenses-by-category`, `/receivables-aging` |
| Reports (Home) | `GET /reports/home`, `GET /reports/home-dashboard` (v1, kept for the released mobile app) |
| AI | `GET /ai/status`, `POST /ai/ask`, `POST /ai/confirm/:id`, `POST /ai/parse-invoice` |
| Billing | `GET /billing/plans`, `GET /billing/subscription`, `POST /billing/checkout`, `POST /billing/cancel`, `POST /billing/webhook/paymob` |
| Public | `GET /public/invoices/:token`, `GET /public/invoices/:token/pdf` |

This table is a sketch. The authoritative, machine-readable surface is
[`openapi.json`](openapi.json) (regenerate with `npm run openapi`) and
[`docs/API_CONTRACT.md`](docs/API_CONTRACT.md).

## Docs & contracts

| Document | What it is |
|---|---|
| [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md) | The source the web and mobile teams build against: every endpoint, enums (invoice statuses, event types, notification types, payment methods), pagination, error envelope, and a **changelog** of breaking/contract changes. |
| [`docs/METRICS.md`](docs/METRICS.md) | The single canonical definition of every Home/report KPI (invoiced, collected [cash basis], net cash, outstanding, collection rate, period-over-period). `/reports/home`, `/reports/summary`, the AI context and insights all compute from these. |
| [`docs/AUDIT.md`](docs/AUDIT.md) | The production-readiness audit (defects, root causes, advisor findings, `admin()` call-sites). |
| [`docs/QA_REPORT.md`](docs/QA_REPORT.md) | Test coverage, the client-call→endpoint→test matrix, and security-review status. |
| [`DEPLOYMENT.md`](DEPLOYMENT.md) | Env vars, release order (migrations → API → clients), the one-time migration-history reconciliation, manual dashboard steps, and rollback. |

## Database tests

The schema has its own test suite that proves the two properties above. It needs a local Postgres,
not your Supabase project:

```bash
# needs the libpq psql on PATH, e.g. on macOS:
PATH="/opt/homebrew/opt/libpq/bin:$PATH" \
  PGHOST=127.0.0.1 PGPORT=54322 PGUSER=postgres PGPASSWORD=postgres ./supabase/tests/run.sh
```

It applies every migration to a throwaway database and checks: VAT and totals, invoice numbering,
the payment lifecycle, that a client cannot write a wrong total, that the public link withholds the
bank account number, that a second user can neither read nor write the first user's data, the
canonical-KPI definitions, per-viewer timeline de-duplication, and the void-invoice repair.
Run it before pushing any migration. There is also a boot-the-real-app e2e suite
(`npm run test:e2e`; set `E2E_STACK=1` for the stack-backed tenant-isolation / public-link /
webhook suites — see `test/README.md`).

## Integrations, and their real status

**Groq (AI)** — working. Set `GROQ_API_KEY`. Without it, `/ai/*` returns a clear 503 and the rest
of the API is unaffected.

**Paymob (cards, subscriptions)** — code complete, not activated. It needs a Paymob merchant
account, and Paymob requires completed business verification to issue one. Until you have those
credentials, leave `PAYMOB_ENABLED=false`; the billing endpoints return a 503 that says so rather
than pretending to work. Two values in `.env.example` — `PAYMOB_INTENTION_PATH` and the HMAC field
order in `paymob.service.ts` — are the documented ones but have changed between Paymob versions.
Confirm both against the integration guide in your own dashboard and test in test mode before
going live.

**ETA e-invoicing** — not implemented, deliberately. See `docs/eta-readiness.md`. The schema
already carries `eta_taxpayer_id`, `eta_branch_id` and `eta_activity_code` on `businesses`, so
adding it later is an addition, not a migration of live invoices.

**Massive** — not integrated. It is a market-data API; Raqimo has no feature that needs market
data. Adding it would be an integration without a business reason.

## Deployment notes

- `SUPABASE_SERVICE_ROLE_KEY` is server-only. If it ever ships inside the Flutter app or the web
  bundle, every business's data is readable by anyone who extracts it from the binary.
- The Paymob webhook must be reachable over HTTPS at a stable URL, and that URL registered in the
  Paymob dashboard.
- Rate limiting is 120 requests/minute per IP. Raise it in `app.module.ts` if the mobile app's
  sync pattern needs more.
