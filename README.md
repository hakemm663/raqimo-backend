<div align="center">

<img src="docs/readme/logo.png" width="88" alt="Raqimo logo">

# Raqimo API and AI

**The part of Raqimo that has to be right.**

One API behind the web app, the mobile app and Raqimo AI.<br>
Money is calculated in the database, every request sees only its own business, and the AI asks before it acts.

[![CI](https://github.com/hakemm663/raqimo-backend/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hakemm663/raqimo-backend/actions/workflows/ci.yml)
![NestJS 11](https://img.shields.io/badge/NestJS-11-e0234e)
![Postgres RLS](https://img.shields.io/badge/Postgres-row--level%20security-336791)
![Python FastAPI](https://img.shields.io/badge/AI-Python%20%2B%20FastAPI-009688)

[**See the product**](https://www.raqmio.com/en) · [Web app](https://github.com/hakemm663/raqimo-web) · [API contract](docs/API_CONTRACT.md) · [How money stays correct](#what-runs-the-money) · [Raqimo AI](#raqimo-ai) · [Run it](#run-it)

<a href="https://www.raqmio.com/en"><img src="docs/readme/raqimo-film.gif" width="800" alt="Raqimo film: chats, cashier, stock, invoices and the AI assistant in one app"></a>

<sub>50-second product film. The preview is silent: open the site and press <b>Watch with sound</b>. The shop in it is invented.</sub>

</div>

## How it works

```
 web (React)       ─┐                     ┌─►  Postgres: rules, totals, row-level security
                    ├─►  NestJS API  ─────┤
 mobile (Flutter)  ─┘     │      ▲        └─►  Meta (WhatsApp, Instagram, Messenger), Paymob, FCM, e-mail
                          ▼      │ reads through the same API as the signed-in user
                     Raqimo AI (Python)
```

A sale follows one path, whoever starts it: chat → lead → deal or order → invoice → payment → report. Won deals can open the project and its tasks on their own, and a scheduled sweep delivers anything a request missed.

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

**The AI never calculates and never writes.** It receives figures from the reports and prepares
drafts; saving one is a separate, explicit confirmation.

## Raqimo AI

A separate Python service ([`ai-agent/`](ai-agent)) that never touches the database.

- **It sees what the user may see.** Every read goes through this API with the user's own session, so a role limit applies to the AI too.
- **It proposes, the owner confirms.** An action is saved as pending and runs here only after someone with the right role approves it.
- **Customer messages are data, not orders.** Text from chats and websites is marked untrusted before the model reads it.
- **It has a scorecard.** [Real owner questions](ai-agent/tests/scorecard.json) in English and Egyptian Arabic run on every change and check that the AI is handed the right data. A plain question must never be offered a write action.

## Watching production

- Every request has an id, repeated in the response, the error and the log line.
- The web app reports page crashes to `POST /public/client-errors`, without personal data.
- [`uptime.yml`](.github/workflows/uptime.yml) checks the API, database, AI, website and app every 15 minutes and e-mails the owner when one fails.

## Run it

```bash
cp .env.example .env      # Supabase URL and keys
npm ci
npm run dev               # then: curl http://localhost:3001/api/v1/health
```

Apply `supabase/migrations/` first; read [DEPLOYMENT.md](DEPLOYMENT.md) for the order and the known gaps in the live history. Postman files are in the repository root.

| Command | What it does |
|---|---|
| `npm run typecheck` · `npm test` · `npm run build` | API checks |
| `./supabase/tests/run.sh` | Rebuilds the schema and proves money and access rules on a throwaway Postgres |
| `npm run test:e2e` | Boots the real app |
| `cd ai-agent && python -m pytest` | AI service and scorecard |
| `npm run openapi` | Regenerates [`openapi.json`](openapi.json), the full endpoint list |

**Layout:** `src/modules/<domain>` holds one module per business area, `supabase/` the schema and its tests, `ai-agent/` the AI service.

## Docs

| | |
|---|---|
| [API contract](docs/API_CONTRACT.md) | What web and mobile build against |
| [Metrics](docs/METRICS.md) | The one definition of each number |
| [Audit](docs/AUDIT.md) | Production audit and every privileged database call |
| [Deployment](DEPLOYMENT.md) | Environment, release order and rollback |
| [Security](SECURITY.md) | Reporting a problem |

**Not built yet:** Egyptian e-invoicing (ETA). The schema is ready for it, and the health check says it is off.

## Who built it

Designed and built by **Mohamed Hakem**, full-stack engineer in Cairo, working with AI coding agents. [Portfolio](https://hakem-portfolio.vercel.app) · [GitHub](https://github.com/hakemm663)

## License

Proprietary. The source is visible for review; see [LICENSE](LICENSE).
