# Raqimo Backend (رقيمو) — NestJS API

The SaaS engine for Raqimo. This backend is the **single source of truth** and
the **only holder of secrets**. Both clients (Flutter `raqimo-mobile`, web
`raqimo-web`) talk to it over REST — they never reach Supabase for data.

## IMPORTANT rules

- **Secrets live only here.** `SUPABASE_SERVICE_ROLE_KEY`, `GROQ_API_KEY`,
  `PAYMOB_SECRET_KEY`, `PAYMOB_HMAC_SECRET`, `ETA_CLIENT_SECRET`,
  `FIREBASE_PRIVATE_KEY` — never return them in a response, log them, or expose
  them to a client. Config comes from env (`.env`, see `.env.example`); never
  hardcode.
- **Service-role (`admin()` in `src/supabase/supabase.service.ts`) bypasses RLS.**
  Business data is ALWAYS read and written with `forUser(jwt)` so Postgres RLS
  applies. `admin()` is allowed only where there is no user, or where the
  write is to a table users must never write themselves:
  the HMAC-verified Paymob webhook; scheduled jobs (`/jobs/run-daily`);
  `AuditService` (append-only `audit_log`); `NotificationsService` (push tokens
  + feed rows); the public-flow RPCs closed to anon (contact form, account
  deletion request/verify/perform); the aggregate
  `public_client_count()` behind `GET /public/stats`; and Team membership writes AFTER
  `BusinessScopeGuard` + `@Roles('owner','admin')` have authorised the caller.
  Anything else reaching for `admin()` is a design bug.
- **The database enforces the business rules** (migration
  `20261001000100_production_hardening.sql`): derived invoice columns, the
  invoice lifecycle, payment rules, same-business references, the free-plan
  limit. The anon key is public, so anything enforced only in TypeScript can be
  bypassed with a direct PostgREST call. Raise rule violations from SQL with
  `errcode 'P0001'` and a `hint` slug; `dbError()` maps them to HTTP.
- **Never return `error.message` from Supabase to a client** — use
  `dbError(error)` (`src/common/db/db-error.ts`). Never interpolate user input
  into `.or()` filters — use `searchTerm()` + `ilikeAny()`.
- **Dates are business dates (Africa/Cairo)** — use `businessToday()` /
  `addDays()` from `src/common/time/business-date.ts`, never
  `new Date().toISOString().slice(0, 10)`.
- **Run `npm run typecheck`, `npm test`, `npm run build` and the schema tests
  (`./supabase/tests/run.sh`, needs a local Postgres) before you finish.**

## Architecture

NestJS, one module per domain under `src/modules/<domain>/` (controller +
service + dto + module). Domains: ai, billing, businesses, customers, eta,
health, invoices, notifications, payments, products, public, reports, team.

- All routes are under the global prefix `API_PREFIX` (`/api/v1`), on `PORT`
  (3001 in dev). See `src/main.ts`.
- Auth: `supabase-auth.guard.ts` verifies the Supabase JWT (Bearer). Tenant
  scope: `business-scope.guard.ts` enforces the `x-business-id` header + role.
- Financial totals are computed in Postgres (triggers/views/RPC), never in TS.
- AI write actions are stored as `pending` proposals and executed only after
  `POST /ai/confirm/:id` — never write to business data straight from `/ai/ask`.

## Conventions

- New endpoint: add to the matching module's controller + service + DTO
  (class-validator). Reuse `SupabaseService.forUser()` for data access.
- Keep `supabase/` migrations in sync with any schema a query depends on.
- `git` etiquette: branches `feat/<scope>-<desc>`, Conventional Commits, PRs
  target `development`.

## Run

```
npm ci
npm run build
npm run start        # or: npm run start:dev
```
