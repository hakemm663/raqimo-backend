# Raqimo Backend (رقيمو) — NestJS API

The SaaS engine for Raqimo. This backend is the **single source of truth** and
the **only holder of secrets**. Both clients (Flutter `raqimo-mobile`, web
`raqimo-web`) talk to it over REST — they never reach Supabase for data.

## IMPORTANT rules

- **Secrets live only here.** `SUPABASE_SERVICE_ROLE_KEY`, `AI_AGENT_KEY`,
  `PAYMOB_SECRET_KEY`, `PAYMOB_HMAC_SECRET`, `ETA_CLIENT_SECRET`,
  `FIREBASE_PRIVATE_KEY` — never return them in a response, log them, or expose
  them to a client. Config comes from env (`.env`, see `.env.example`); never
  hardcode.
- **Service-role (`admin()` in `src/supabase/supabase.service.ts`) bypasses RLS.**
  Business data is ALWAYS read and written with `forUser(jwt)` so Postgres RLS
  applies. `admin()` is allowed only where there is no user, or where the
  write is to a table users must never write themselves:
  the HMAC-verified Paymob webhook; scheduled jobs (`/jobs/run-daily`);
  plan-active notices (`PlanNoticeService`: Paymob webhook + `/jobs/run-events`);
  `AuditService` (append-only `audit_log`); `NotificationsService` (push tokens
  + feed rows); the public-flow RPCs closed to anon (contact form, account
  deletion request/verify/perform); the aggregate
  `public_client_count()` behind `GET /public/stats`; the token-addressed
  `public_delivery_status()` behind `GET /public/track/:token` and
  `public_delivery_set_destination()` behind `POST /public/track/:token/location`; and Team
  membership writes — including the employee-account invitation
  (`auth.admin.createUser + Mailjet credentials email`), the HR archive/restore/
  role sync of `business_members`, and the "set your password" link
  (`auth.admin.generateLink`, type recovery) — AFTER `BusinessScopeGuard` +
  `@Roles('owner','admin')` have authorised the caller. HR records themselves
  (`employees`, `shift_templates`, `hr_documents`, goals, reviews) always go
  through `forUser()` + RLS.
  Meta social (src/modules/social): the X-Hub-Signature-256-verified Meta
  webhook (inbound messages, delivery statuses + pricing, Lead Ads), the OAuth
  callback after its HMAC-signed state is verified and the starter is re-checked
  as owner/admin, channel token reads AFTER the caller's RLS read of the
  conversation/post succeeded, scheduled post publishing, scheduled payment-reminder templates (`/jobs/run-daily`), append-only
  `usage_events` metering, WhatsApp Embedded Signup (channel + encrypted token +
  PIN) AFTER `@Roles('owner','admin')`, and channel health
  (`social_channel_health` RPC, service-role only) from the daily probe or a Graph
  auth failure on send. Meta tokens are AES-256-GCM encrypted
  (`SOCIAL_TOKEN_KEY`) in `*_secrets` tables that have no client grants.
  The Meta-webhook AI action port (`social/webhook-actions.ts`): hand-off
  routing (member/deal/workload reads, the conversation assign + `ai_paused`,
  assignee/owner notifications), the pure trial link, ONE pending owner
  approval card for a trial link or a discount request, and forwarding a ready
  lead to `AgentActionsService.queueLeadPayment` (pending owner card + notice,
  no invoice written until the owner confirms). Every query is pinned to the
  channel row's business id and only for the pinned `WEBHOOK_LIVE_TOOLS`. The
  service-role key is never passed to `forUser()` (it throws). WhatsApp
  payment-reminder / invoice templates sent outside the 24 h window from
  `POST /invoices/:id/remind|send-whatsapp`, AFTER the caller's RLS read of the
  invoice and `@Roles` (via `SocialService.sendSystemTemplate`).
  Billing: invoice payment-link create + supersede (`payment_links`, no client
  writes) AFTER `BusinessScopeGuard` + `@Roles` + the caller's RLS read of the
  invoice; the HMAC-verified Paymob invoice callback
  (`PaymentLinksService.applyInvoiceCallback`, matched on the signed `order.id`).
  Under the Meta webhook: the `lead_qualifications` write (`recordQualification`),
  the lead's deal lookup and the fallback hand-off notice in
  `SocialService.runAgent`, all pinned to the channel's business id.
  The `invoice_events` 'delivered' day marker of `/invoices/:id/remind|send-whatsapp`
  (one WhatsApp per invoice per day; RLS refuses sales inserts there), pinned to
  the business + invoice, AFTER the caller's RLS read of the invoice.
  AI owner approval cards (`AgentActionsService.ownerCard`, the
  `request_discount_approval` card): ONE pending `ai_tool_calls` row on the
  OWNER's account, de-duplicated on `_idem`, plus an owner notice; only the
  owner's own confirm runs it, and chat text is stored as untrusted customer words.
  The lifecycle chain (`lifecycle/automation.service.ts`: lead → deal,
  won/paid → project + tasks, `business_events` markers, the 48 h sweep), pinned
  to the business id, only for opted-in businesses; it acts on its own only for
  the Paymob webhook, the sweep, the Meta-webhook lead qualification or an
  owner/admin actor — anyone else only gets an owner notice.
  Anything else reaching for `admin()` is a design bug.
- **The database enforces the business rules** (migration
  `20261001000100_production_hardening.sql`): derived invoice columns, the
  invoice lifecycle, payment rules, same-business references, the free-plan
  limit. The anon key is public, so anything enforced only in TypeScript can be
  bypassed with a direct PostgREST call. Raise rule violations from SQL with
  `errcode 'P0001'` and a `hint` slug; `dbError()` maps them to HTTP.
- **`businesses` is private by column.** Bank, registration and ETA columns have no
  SELECT grant; never `select('*')` there. Read them with `myBusinesses()` /
  `invoiceIssuer()` (`src/modules/businesses/business-read.ts`), which apply the role.
  A new column on that table is unreadable until its migration grants it.
- **Never return `error.message` from Supabase to a client** — use
  `dbError(error)` (`src/common/db/db-error.ts`). Never interpolate user input
  into `.or()` filters — use `searchTerm()` + `ilikeAny()`.
- **Dates are business dates (Africa/Cairo)** — use `businessToday()` /
  `addDays()` from `src/common/time/business-date.ts`, never
  `new Date().toISOString().slice(0, 10)`.
- **Run `npm run typecheck`, `npm test`, `npm run build` and the schema tests
  (`./supabase/tests/run.sh`, needs a local Postgres) before you finish.**

## Roles (v2 Business OS)

- Ladder roles: owner > admin > accountant > viewer. Employee roles: sales,
  courier, staff — outside the ladder; a `@Roles()` list lets them through only
  when it names them. Finance (`payments`, `reports`, `ai`, expense reads) is
  ladder-only; RLS (migration `20261213000200_role_scoped_access.sql`) hides the
  ledger from courier/staff (and expenses from sales) even on direct PostgREST.
- `GET /workspace/context` is the single source the clients use to shape a
  role-based UI (modules + canWrite). Keep `workspace.presets.ts` in step with
  any `@Roles` / RLS change.
- New domain tables go through `TableRepo` (`src/common/db/table-repo.ts`) with
  `forUser()`; business rules live in SQL triggers with `P0001` + hint slugs
  mapped in `db-error.ts`.

## Architecture

NestJS, one module per domain under `src/modules/<domain>/` (controller +
service + dto + module). Domains: ai, billing, businesses, customers, eta,
health, invoices, notifications, payments, products, public, reports, team,
and the v2 Business OS: workspace, crm, work, commerce, deliveries, hr.

- All routes are under the global prefix `API_PREFIX` (`/api/v1`), on `PORT`
  (3001 in dev). See `src/main.ts`.
- Auth: `supabase-auth.guard.ts` verifies the Supabase JWT (Bearer). Tenant
  scope: `business-scope.guard.ts` enforces the `x-business-id` header + role.
- Financial totals are computed in Postgres (triggers/views/RPC), never in TS.
- Raqimo AI: the model runs only in the Python agent service (`ai-agent/`,
  reached via `AgentClient` with `AI_AGENT_URL` + `AI_AGENT_KEY`). The agent
  reads through this API with the caller's JWT (RLS applies) and only
  *proposes* actions. Proposals are stored as `pending` in `ai_tool_calls` and
  executed here after `POST /ai/confirm/:id` (role re-checked via
  `allowedActions` in `ai-policy.ts`) — never write business data from `/ai/ask`.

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
