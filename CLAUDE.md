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
- **Service-role (`admin()` in `src/supabase/supabase.service.ts`) bypasses RLS
  and is allowed in exactly two places:** the HMAC-verified Paymob webhook, and
  scheduled jobs that run with no user. Everything user-facing MUST use
  `forUser(jwt)` so Postgres RLS applies as if the caller made the request. If
  you reach for `admin()` in a normal controller, the design is wrong.
- **Run `npm run typecheck` and `npm run build` before you finish.** Must be clean.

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
