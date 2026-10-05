# Raqimo API Contract (رقيمو)

**Status:** living skeleton. Endpoint rows are authoritative for method / path /
guards / roles / throttle (generated from the controllers); request/response body
detail is filled per endpoint over time. The **enum sections (A–D)**, the
**pagination rules**, the **error envelope**, and the **changelog** are
authoritative now.

- Base URL: all routes under the global prefix **`/api/v1`** (`API_PREFIX`).
- Auth: `Authorization: Bearer <supabase-jwt>` on every non-`@Public()` route
  (verified locally via JWKS — `SupabaseAuthGuard`).
- Tenant scope: business-scoped routes require the **`X-Business-Id`** header
  (UUID); `BusinessScopeGuard` confirms membership through the caller's JWT so
  **Postgres RLS** answers, and enforces `@Roles()`.
- Money figures: see **`docs/METRICS.md`** (canonical KPI contract). The numbers
  in `/reports/*`, `/ai/*` are defined there, not here.
- Machine-generated OpenAPI: `scripts/generate-openapi.ts` → `openapi.json`
  (and served at `/api/v1/docs`).

---

## Error envelope (every failure)

```jsonc
{
  "statusCode": 403,
  "code": "forbidden",            // stable machine slug the clients switch on
  "message": "…",                 // safe to show a user (string or string[])
  "requestId": "…",               // echoed as X-Request-Id; use for log lookup
  "path": "/api/v1/customers",
  "timestamp": "2026-10-02T00:00:00.000Z"
}
```

- `message` may be a `string[]` for validation errors (class-validator).
- Internal detail (SQL, stack, table/column) is **never** returned; it is logged
  server-side with `requestId`.

### Common `code` values

| HTTP | `code` | When |
|---|---|---|
| 400 | `bad_request` | validation failure, missing/invalid `X-Business-Id`. |
| 401 | `unauthorized` | missing/invalid/expired bearer token. |
| 403 | `forbidden` | not a member of the business, or role not permitted. |
| 404 | `not_found` | resource missing, or public token invalid. |
| 402 | `free_plan_limit` | free-plan monthly invoice cap reached. |
| 409 | `invoice_has_payments` | destructive action blocked by existing payments. |
| 429 | `too_many_requests` | throttler limit exceeded. |
| 500 | `internal_error` | unexpected — generic message only. |

> Fill in: the complete per-endpoint `code` list as business errors are catalogued.

---

## Pagination (list endpoints)

Query params, validated (`class-validator`):

| Param | Rule | Meaning |
|---|---|---|
| `limit` | int, 1–100 (default per endpoint) | page size. |
| `offset` | int, ≥ 0 | row offset. |
| `page` | int, ≥ 1 | 1-based page (web). Converted to `offset` when `offset` is absent. |
| `search` | string (≤ 120) | free-text filter; sanitized server-side (`searchTerm()`). |

Responses are arrays (or `{ items, … }` where documented). Totals, when present,
come from the DB, not a client count.

---

## A. `invoice_status`

`draft | sent | partial | paid | overdue | void`

- Authoritative DB enum (`core_schema` + `reconcile` add `void`); TS
  `INVOICE_STATUSES` (`invoices.dto.ts`) matches.
- `void` is the cancellation state (NOT `cancelled` — that label is invalid for
  this enum; any `'cancelled'` predicate in SQL is a bug being removed).
- List filter accepts a pseudo-status **`open`** = `{sent, partial, overdue}`.
- KPI treatment: see `docs/METRICS.md` (`void` excluded everywhere; `draft`
  excluded from `invoiced`/`collected`/`outstanding`/`collection_rate`).

## B. `payment_method`

`cash | instapay | mobile_wallet | bank_transfer | card | cheque | other`

- DB enum (`payment_methods_installments`) and TS `PAYMENT_METHODS`
  (`payments.dto.ts`) are identical, same order.
- Legacy free-text is mapped at migration time (`wallet → mobile_wallet`,
  `bank`/`transfer → bank_transfer`, `check → cheque`).

## C. Timeline event enum (client-facing)

`GET /invoices/:id/timeline` returns the **raw** `invoice_event` rows, newest
first — the contract the deployed web and mobile clients are built against (they
match milestones on the raw `type` names, read `created_at`, and collapse repeats
themselves; the web also subscribes to the same raw rows via Supabase Realtime):

`sent | delivered | link_opened | viewed | pdf_downloaded | paid`

Each row: `{ id, type, channel, created_at, meta }`. `meta.view_count` carries
the write-time de-duplication count for repeated opens/views.

- **De-duplication happens at write time** (`log_invoice_event`: same viewer/IP
  within 30 min bumps `meta.view_count` instead of inserting a new row), so the
  read is a straight pass-through.
- **Owner-preview views are never emitted** — `log_invoice_event` drops them at
  write time via `p_viewer_id` (the business previewing its own share link is not
  a customer view), so they never reach the timeline.
- IP and user-agent stay server-side and are not returned.

## D. `notification` type (union)

`invoice_viewed | payment_received | overdue_alert | installment_due | subscription_activated | account_health | invoice_created | overdue_digest`

These are the **8 persisted types** enforced by the `notifications_type_check` DB
CHECK constraint. No other value may be inserted.

| Type | When emitted | Notes |
|---|---|---|
| `invoice_viewed` | Customer opens the share link | Fires once per unique viewer |
| `payment_received` | Payment recorded on an invoice | |
| `overdue_alert` | Scheduler — invoice crosses due date | |
| `installment_due` | Scheduler — upcoming instalment | |
| `subscription_activated` | Billing — plan goes active | |
| `account_health` | Scheduler — periodic health check | |
| `invoice_created` | Invoice created by any team member | Wave-2 addition |
| `overdue_digest` | Scheduled weekly/daily digest | Wave-2 addition; body carries count |

- Every notification is **bilingual** (title/body en+ar) and **emoji-free** in
  persisted and pushed text.
- FCM data payload: `{ type, invoice_id }`.
- **Unread count** = `COUNT(*) WHERE read_at IS NULL` (a real DB count, not the
  length of a capped feed page).

---

## Endpoints by module

Legend — Guards: `Auth` (bearer required), `Scope` (`BusinessScopeGuard` +
`X-Business-Id`), `Public` (no auth). Roles column lists `@Roles()` when set
(otherwise any member). Throttle shows per-route overrides (default budget:
300 / 60 s per caller).

### health
| Method | Path | Guards | Roles | Throttle | Notes |
|---|---|---|---|---|---|
| GET | `/health` | Public | — | — | 503 when DB is unreachable. |

### me
| Method | Path | Guards | Notes |
|---|---|---|---|
| GET | `/me` | Auth | current user profile. |
| PATCH | `/me` | Auth | update profile. |
| DELETE | `/me` | Auth | delete own account (RPC). |

### businesses
| Method | Path | Guards | Roles | Notes |
|---|---|---|---|---|
| GET | `/businesses` | Auth | — | businesses the caller belongs to. |
| POST | `/businesses` | Auth | — | create (caller becomes owner via trigger). |
| GET | `/businesses/:id` | Auth(+RLS) | — | **TODO: confirm scope/role guard** (AUDIT: PATCH/logo writes lack explicit guard — rely on RLS). |
| PATCH | `/businesses/:id` | Auth(+RLS) | — | bank/profile fields — RLS must restrict UPDATE to owner/admin. |
| GET | `/businesses/:id/members` | Auth(+RLS) | — | |
| POST | `/businesses/:id/logo/upload-url` | Auth(+RLS) | — | signed upload URL. |
| POST | `/businesses/:id/logo/complete` | Auth(+RLS) | — | |
| DELETE | `/businesses/:id/logo` | Auth(+RLS) | — | |

### customers
| Method | Path | Guards | Roles | Notes |
|---|---|---|---|---|
| GET | `/customers` | Scope | member | paginated; `search`. |
| POST | `/customers` | Scope | owner, admin, accountant | |
| GET | `/customers/:id` | Scope | member | |
| GET | `/customers/:id/statement` | Scope | member | |
| PATCH | `/customers/:id` | Scope | owner, admin, accountant | |
| DELETE | `/customers/:id` | Scope | owner, admin, accountant | |

### products
| Method | Path | Guards | Roles | Notes |
|---|---|---|---|---|
| GET | `/products` | Scope | member | |
| GET | `/products/insights` | Scope | member | |
| GET | `/products/:id` | Scope | member | |
| POST | `/products` | Scope | owner, admin, accountant | |
| PATCH | `/products/:id` | Scope | owner, admin, accountant | |
| DELETE | `/products/:id` | Scope | **owner, admin** ⚠️ | AUDIT roles-bug: duplicate/contradictory `@Roles` (lines 98–100) effectively lets `accountant` through. Target: owner, admin. |

### invoices
| Method | Path | Guards | Roles | Throttle | Notes |
|---|---|---|---|---|---|
| GET | `/invoices` | Scope | member | | filter by status incl. `open`. |
| GET | `/invoices/quota` | Scope | member | | free-plan usage. |
| GET | `/invoices/:id` | Scope | member | | |
| GET | `/invoices/:id/pdf` | Scope | member | | authed PDF. |
| POST | `/invoices` | Scope | owner, admin, accountant | | |
| PATCH | `/invoices/:id` | Scope | owner, admin, accountant | | |
| DELETE | `/invoices/:id` | Scope | owner, admin, accountant | | blocked when payments exist. |
| POST | `/invoices/:id/share` | Scope | owner, admin, accountant | | returns share token. |
| POST | `/invoices/:id/send` | Scope | owner, admin, accountant | | |
| POST | `/invoices/:id/shared` | Scope | owner, admin, accountant | | marks shared. |
| GET | `/invoices/:id/timeline` | Scope | member | | returns **client enum C**. |

### payments / installments / expenses *(controller has no path prefix)*
| Method | Path | Guards | Roles | Throttle | Notes |
|---|---|---|---|---|---|
| GET | `/payments` | Scope | member | | |
| POST | `/payments` | Scope | owner, admin, accountant | | mobile pay path. |
| POST | `/invoices/:invoiceId/pay` | Scope | owner, admin, accountant | | web pay (installment/remainder). |
| PATCH | `/payments/:id` | Scope | owner, admin, accountant | | |
| DELETE | `/payments/:id` | Scope | owner, admin, accountant | | |
| GET | `/installments` | Scope | member | | |
| GET | `/expenses` | Scope | member | | |
| GET | `/expenses/categories` | Scope | member | | |
| POST | `/expenses` | Scope | owner, admin, accountant | | |
| PATCH | `/expenses/:id` | Scope | owner, admin, accountant | | |
| DELETE | `/expenses/:id` | Scope | owner, admin, accountant | | |
| POST | `/expenses/receipt/scan` | Scope | member | 10/min | base64 receipt → AI parse. |
| POST | `/expenses/:id/receipt/upload-url` | Scope | owner, admin, accountant | | |
| POST | `/expenses/:id/receipt/complete` | Scope | owner, admin, accountant | | |
| GET | `/expenses/:id/receipt/url` | Scope | member | | signed URL. |
| DELETE | `/expenses/:id/receipt` | Scope | owner, admin, accountant | | |

### reports *(numbers defined in METRICS.md)*
| Method | Path | Guards | Notes |
|---|---|---|---|
| GET | `/reports/home` | Scope | **canonical Home** (v2). |
| GET | `/reports/home-dashboard` | Scope | **v1 shape preserved** (backward compat). |
| GET | `/reports/summary` | Scope | canonical KPIs. |
| GET | `/reports/dashboard` | Scope | `dashboard_summary` RPC. |
| GET | `/reports/series` · `/top-products` · `/top-customers` · `/collection-speed` · `/expenses-by-category` · `/receivables-aging` · `/cash-flow` · `/cash-flow-forecast` · `/burn-rate` · `/vat-summary` | Scope | report reads. |
| GET / PUT | `/reports/fiscal-settings` | Scope | |

### ai *(class-scoped `BusinessScopeGuard`)*
| Method | Path | Roles | Throttle | Notes |
|---|---|---|---|---|
| GET | `/ai/insights` | member | | ranked, bilingual (engine). |
| GET | `/ai/audit` | member | 20/min | executive audit. |
| GET | `/ai/analyze` | member | 30/min | `scope`-based. |
| GET | `/ai/status` · `/ai/conversations/latest` · `/ai/alerts` | member | | |
| POST | `/ai/ask` | member | 15/min | returns a **pending proposal** for writes. |
| POST | `/ai/parse-invoice` | owner, admin, accountant | 15/min | |
| POST | `/ai/confirm/:id` | owner, admin, accountant | | executes a pending proposal under the caller JWT. |
| POST | `/ai/reject/:id` | member | | |
| POST | `/ai/whatsapp-reminder` | owner, admin, accountant | | |

### team *(class-scoped `BusinessScopeGuard`)*
| Method | Path | Roles | Notes |
|---|---|---|---|
| GET | `/team` | member | list members. |
| POST | `/team/invite` | owner, admin | |
| PATCH | `/team/:userId/role` | owner, admin | owner immutable; no self-change. |
| DELETE | `/team/:userId` | owner, admin | |

### notifications
| Method | Path | Guards | Notes |
|---|---|---|---|
| POST | `/notifications/token` | Auth | register FCM device token. |
| DELETE | `/notifications/token` | Auth | |
| GET | `/notifications` | Auth | feed; see **D** for unread semantics. |
| PATCH | `/notifications/:id/read` | Auth | |
| PATCH | `/notifications/read-all` | Auth | |
| GET | `/notifications/account-health` | Auth+Scope | readiness. |

### billing
| Method | Path | Guards | Roles | Notes |
|---|---|---|---|---|
| GET | `/billing/plans` | Public | — | plan catalogue. |
| GET | `/billing/subscription` | Scope | — | current subscription. |
| POST | `/billing/checkout` | Scope | owner, admin | Paymob intention. |
| POST | `/billing/cancel` | Scope | owner, admin | |
| POST | `/billing/webhook/paymob` | Public | — | **HMAC-verified internally**; plan/amount/business must come from the server-stored pending txn (AUDIT S1), idempotent on replay (S2). |

### public *(unauthenticated share links)*
| Method | Path | Throttle | Notes |
|---|---|---|---|
| GET | `/public/invoices/:token` | 30/min | customer-facing fields only; no internal leak. |
| GET | `/public/invoices/:token/pixel.gif` | 60/min | open-tracking pixel. |
| GET | `/public/invoices/:token/pdf` | 10/min | PDF; owner preview not tracked. |

### support *(public, no path prefix)*
| Method | Path | Throttle | Notes |
|---|---|---|---|
| POST | `/contact` | 5/min | contact form → support inbox + auto-reply. |
| POST | `/account-deletion/request` | 5/min | emails an OTP. |
| POST | `/account-deletion/confirm` | 10/min | OTP → `perform_account_deletion` RPC. |

### jobs *(`@ApiExcludeController` — scheduler only)*
| Method | Path | Guards | Notes |
|---|---|---|---|
| GET/POST | `/jobs/run-daily` | Public + `X-Cron-Secret` (timing-safe) | refuses when `CRON_SECRET` unset. |

---

## Changelog

> Breaking/semantic changes clients must act on. Newest first.

- **collection_rate null semantics** — `collection_rate` is **`null` (render
  "—")** when no invoices were issued in the period (denominator = 0), and is
  clamped to `[0, 100]`. Clients must stop rendering `0%` for "no data". (See
  METRICS.md §6-pre.)
- **notification type union (8 types)** — the set of `notification.type` values
  is now fixed to **8 DB-enforced types** (contract D):
  `invoice_viewed | payment_received | overdue_alert | installment_due |
  subscription_activated | account_health | invoice_created | overdue_digest`.
  Wave-2 added `invoice_created` (fires when any team member creates an invoice)
  and `overdue_digest` (scheduled weekly/daily digest carrying overdue count).
  All persisted text is bilingual and emoji-free; unread = `COUNT(read_at IS NULL)`.
- **timeline stays on raw event types** — `GET /invoices/:id/timeline` returns
  the raw rows (`sent | delivered | link_opened | viewed | pdf_downloaded | paid`,
  with `created_at` + `meta.view_count`), which is the contract the released web
  and mobile clients match on. (An earlier draft renamed/collapsed these to a new
  enum and broke the live clients' activity view — reverted.) De-dup and
  owner-preview exclusion happen at write time, so the data is already clean.
- **net_cash relabel (+alias)** — the figure `collected − expenses` is
  **`net_cash`** ("Net cash", not "Net profit"). `net_profit` remains as a
  **deprecated alias** with the same value for backward compatibility.
- **collected → cash basis** — `collected` is now **Σ payments by `paid_at`**
  (excluding payments on void invoices), not the total of paid invoices issued
  in-period. (See METRICS.md §2.)

### Backward-compat guarantees
- `GET /reports/home-dashboard` (v1) keeps its existing response shape.
