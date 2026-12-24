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

## Web app map (Phase 0 audit, 2026-12-15) — the backlog

Source: `raqimo-web` `src/os/OsApp.tsx` (sidebar), `src/os/services/workspaceSeed.ts`
(`WorkspaceSnapshot`), `src/os/services/workspaceRepository.ts` (blob sync via
`GET /workspace/state`, `PUT /workspace/state/:collection`).
**Rule for the web agent:** a page whose row says *API* must read and write only
the listed endpoints; it must not read the same data from the workspace store.

### `workspace_state` collections

Status: **real** = table + API exist; **migrate** = needs a table/API (phase in
brackets); **UI-only** = a per-device or per-user view setting, may stay in the blob;
**drop** = must not be stored at all.

| Collection | Status | Backing table → endpoints | Notes |
|---|---|---|---|
| `businessProfile` | real | `businesses` → `GET /workspace/context`, `PATCH /workspace/profile` | merged from the account on load; do not sync |
| `team` | real | `business_members` → `GET /team` | |
| `companies` | real | `companies` → `/crm/companies` | Tasks/CRM drawers still read the blob copy — switch to API |
| `contacts`, `leads` | real | `customers` (`lifecycle_stage`, `lead_status`) → `/customers`, `POST /crm/leads/:id/convert` | same: drawers, Command Center, Quick Create read the blob |
| `deals` | real | `deals` → `/crm/deals`, `/crm/pipeline` | |
| `activities` | real | `activities` → `/crm/activities` (follow-ups = activities with `due_at`) | |
| `projects` | real [A ✓] | `projects` → `/work/projects` | + description, owner, members, color, board template, priority, tags, company; import via `POST /work/import` |
| `milestones` | real [A ✓] | `project_milestones` → `/work/projects/:id/milestones`, `/work/milestones/:id` | |
| `tasks` | real [A ✓] | `tasks` → `/work/tasks` | + parent, start date, estimate, actual, tags, dependencies, attachments |
| `comments` | real [A ✓] | `task_comments` → `/work/tasks/:id/comments` | @mentions → notifications |
| `invoices`, `expenses` | real | finance API | never stored in the blob (SKIP list) |
| `savedLeadFilters` | UI-only | — | per-user view preference |
| `socialAccounts` | real | `social_channels` → `GET /social/status` | blob copy is unused by routed pages |
| `whatsappTemplates` | real | Meta → `GET /social/conversations/:id/templates`; `social_quick_replies` → `/social/quick-replies` | |
| `conversations`, `messages` | real | `social_conversations`, `social_messages` → `/social/conversations*` | |
| `socialPosts` | real | `social_posts` → `/social/posts*` | |
| `socialCampaigns` | real (read-only) | Meta → `GET /social/ads/insights` | |
| `reminderRules` | real (invoice part, C2) | `invoice_reminder_settings` → `/invoice-reminders/settings` | follow-up rules stay for F |
| `roles` | migrate? [E] | fixed role enum on `business_members` | custom role definitions aren't modelled; owner decision needed |
| `employees` | real | `employees` → `/hr/employees*` | |
| `geofenceConfig` | real | `businesses` geofence columns → `/workspace/profile` | |
| `attendanceRecords` | real | `attendance` → `/hr/attendance*` | |
| `shiftTemplates` | real | `shift_templates` → `/hr/shifts` | |
| `shiftAssignments` | real (partial) [E] | `employees.shift_id` | one shift per employee; per-date rota not modelled |
| `leaveRequests` | real | `leave_requests` → `/hr/leave*` | Workload/My Tasks still read the blob — switch to `GET /hr/leave` |
| `catalog` | real [D] | `products` → `/products` | ops pages read the blob — switch |
| `warehouses` | migrate [D] | — | no table; stock is single-location (`products.stock_qty`) |
| `inventory` | migrate [D] | `products.stock_qty` | per-warehouse stock not modelled |
| `stockMovements` | real [D] | `stock_movements` → `/commerce/stock/movements` | ops pages read the blob — switch |
| `orders` | real [D] | `orders`, `order_items` → `/commerce/orders*` | ops pages read the blob — switch |
| `deliveries` | real [D] | `deliveries` → `/deliveries*`, `GET /public/track/:token` | ops pages read the blob — switch |
| `aiProviders` | drop | — | the model runs server-side in `ai-agent/`; no provider keys in the browser |
| `aiAgents` | migrate [F] | — | agents/automations hub |
| `aiExecutionHistory` | real [F ✓] | `ai_tool_calls` → `GET /ai/history` | paginated, filterable by status |
| `integrations`, `restConfigs`, `webhooks`, `syncRules` | migrate [F] | — | no backend; outbound webhook secrets must live server-side |
| `notifications` | real | `notifications` → `/notifications*` | |
| `auditEvents` | real | `business_events` → `GET /workspace/events` | |

### Sidebar pages → endpoints

| Page id | Component | Data today | Endpoints (target) | Phase |
|---|---|---|---|---|
| `home` | overview/BusinessOverviewPage | API + blob (`leads`) | `/reports/home-dashboard`, `/workspace/today`, `/crm/overview` | C |
| `finance-analytics`, `reports` | DashboardTab, ReportsHub | API | `/reports/*` | C |
| `invoices`, `new-invoice`, `expenses` | InvoicesTab, CreateInvoiceTab | API | `/invoices*`, `/recurring-invoices*`, `/invoice-reminders*`, `/payments*`, `/expenses*`, `/expense-budgets*` | C (C1–C3 ✓) |
| `customers`, `products` | CustomersTab, ProductsTab | API | `/customers*`, `/products*` | — |
| `social-inbox` | social/SocialInboxPage | API | `/social/conversations*`, `/social/messages/:id/*`, `/social/quick-replies*`, `/social/inbox/stats`, `/social/assignment-rules` | B (B1 ✓) |
| `social-publishing` | social/PublishingAdsPage | API | `/social/posts*`, `/social/ads/insights`, `/social/ads/attribution` | B (B3 ✓) |
| `social-channels` | social/SocialChannelsPage | API | `/social/status`, `/social/connect-url`, `/social/whatsapp/embedded-signup`, `/social/channels/:id` | B (B2 ✓) |
| `social-usage` | social/UsagePricingPage | API | `/social/usage` | B |
| `crm-overview` | crm/CrmOverviewPage | API | `/crm/overview` | — |
| `crm-leads`, `crm-contacts`, `crm-companies`, `crm-activities`, `crm-followups` | crm/CrmPages | API | `/customers*` (`sort=score`, `band`), `/crm/companies*`, `/crm/activities*`, `/crm/leads/:id/convert`, `/crm/deals/:id/project` | B (B4 ✓) |
| `crm-deals` | crm/DealsPage | API | `/crm/deals*`, `/crm/pipeline` | B |
| `tasks-overview` | tasks/TasksOverview | **blob** → API ready | `GET /work/overview` | **A ✓** |
| `tasks-my`, `tasks-work` | tasks/MyTasksPage | **blob** → API ready | `GET /work/tasks?assignee=me`, `PATCH /work/tasks/:id` | **A ✓** |
| `tasks-projects` | tasks/ProjectsPage (+ProjectDetailView) | **blob** → API ready | `/work/projects*`, `/work/projects/:id/milestones*`, `/work/projects/:id/members*` | **A ✓** |
| `tasks-boards` | tasks/BoardsPage (+TaskBoardView, TaskDetailDrawer) | **blob** → API ready | `/work/tasks*`, `POST /work/tasks/:id/move`, `/work/tasks/:id/comments*`, `/work/tasks/:id/attachments*`, `/work/tasks/:id/dependencies*` | **A ✓** |
| `tasks-calendar` | tasks/CalendarPage | **blob** → API ready | `GET /work/calendar?from&to` | **A ✓** |
| `tasks-timeline` | tasks/TimelinePage | **blob** → API ready | `GET /work/timeline?from&to` | **A ✓** |
| `tasks-workload` | tasks/WorkloadPage | **blob** → API ready | `GET /work/workload` | **A ✓** |
| `ops-inventory`, `ops-movements` | operations/ProductsInventoryPage | **blob** | `/products*`, `/commerce/stock/*` (+ warehouses) | D |
| `ops-orders`, `ops-fulfillment` | operations/OrdersFulfillmentPage | **blob** | `/commerce/orders*` | D |
| `ops-deliveries`, `ops-tracking` | operations/DeliveriesTrackingPage | **blob** | `/deliveries*`, `/public/track/:token` | D |
| `hr-overview`, `hr-employees` | hr/TeamOverviewEmployees | API | `/hr/overview`, `/hr/employees*`, `/hr/documents*` | E |
| `hr-attendance`, `hr-shifts` | hr/AttendanceShiftsPage | API | `/hr/attendance*`, `/hr/shifts*`, `/hr/team-locations` | E |
| `hr-leave`, `hr-approvals`, `hr-roles`, `hr-performance` | hr/LeaveRolesPerformancePage | API | `/hr/leave*`, `/team/:id/role`, `/hr/goals*`, `/hr/reviews*` | E |
| `ai` | AiAccountantTab | API | `/ai/ask`, `/ai/confirm/:id`, `/ai/reject/:id`, `/ai/conversations/latest` | F |
| `ai-automations`, `ai-history` | intelligence/IntelligencePages | **blob** | `GET /ai/history?page&limit&status` | F ✓ (history list built; automations engine TBD) |
| `conn-integrations`, `conn-webhooks` | integrations/IntegrationsPage | **blob** | — (not built) | F |
| `settings-*` | SettingsTab, SettingsPages, NotificationsTab | API | `/me`, `/businesses*`, `/billing*`, `/notifications*`, `/workspace/profile` | — |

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
| DELETE | `/notifications/token` | Auth | `{ fcmToken }` removes this device. `{ allDevices: true }` removes all. Neither → `{ cleared: false }`. |
| GET | `/notifications` | Auth | feed; see **D** for unread semantics. |
| PATCH | `/notifications/:id/read` | Auth | |
| PATCH | `/notifications/read-all` | Auth | |
| GET | `/notifications/account-health` | Auth+Scope | readiness. |
| GET | `/notifications/preferences` | Auth | `{ groups: [{ id, label: { en, ar }, enabled }], quiet: { from, to } \| null }`. Draw the switches from this list. |
| PATCH | `/notifications/preferences` | Auth | `{ muted?: string[], quiet?: { from: "22:00", to: "08:00" } \| null }` (Cairo hours). `muted` replaces the list. Stops the push on every device; the inbox keeps the row. |

**Push message.** Every push carries `notification` (title, body in the user's language) and string `data`:
`type`, `route` (`invoices, orders, deliveries, tasks, projects, leave, crm, leads, followups, inventory, proposals,
expenses, budgets, billing, social, social-publishing, home`), `url` (web path), and when known `notification_id`,
`business_id`, `invoice_id`, `entity_id`, `action`. Clients open `route` + id and mark `notification_id` as read.
Android uses channel `raqimo_main` and `tag`, so a newer push about the same record replaces the older one.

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

### work — Workspace & Tasks (Phase A) *(class-scoped `BusinessScopeGuard`)*

Pages: `tasks-overview`, `tasks-my`, `tasks-work`, `tasks-projects`, `tasks-boards`,
`tasks-calendar`, `tasks-timeline`, `tasks-workload`. These pages must stop reading
`projects`, `milestones`, `tasks`, `comments` from the workspace store.

**Who can do what** (RLS enforces it; the API returns 403/404):
owner/admin plan everything; accountant/viewer/sales read all tasks and projects;
staff/courier see the tasks assigned to them (and ones they created), can change their
status, position and `actualMinutes`, comment, and attach files. Changing title,
dates, assignee, priority, project, tags or parent on someone else's task →
`403 task_field_locked`.

**Row shape.** Table rows come back **snake_case**, as stored. The feeds
(`overview`, `calendar`, `timeline`, `workload`) and request bodies are **camelCase**.

**Enum mapping (web → API):**

| Web | API |
|---|---|
| Task `Backlog / To Do / In Progress / In Review / Blocked / Done / Cancelled` | `backlog / todo / in_progress / review / blocked / done / cancelled` |
| Priority `No Priority / Low / Medium / High / Urgent` | `none / low / medium / high / urgent` |
| Project `Planning / Active / On Hold / Completed / Archived` | `planning / active / on_hold / done / archived` (+ `cancelled`) |
| Milestone `upcoming / at_risk / completed` | same |
| `templateId` | `board_template`: `general / software / marketing / client / personal` |
| `estimatedMinutes`, `labels`, `dependencyIds` | `estimate_minutes`, `tags`, `POST /work/tasks/:id/dependencies` |
| team member id `"me"` | the signed-in user's id (`GET /team`) |

**Endpoints**

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/work/overview` | any member | → `{ today, weekStart, total, open, overdue, dueToday, dueThisWeek, completedThisWeek, unassigned, mine:{open,overdue,dueToday}, byStatus:{status:n}, byPriority:{priority:n}, projects:{active, atRisk, top:[{id,name,color,status,dueDate,taskCount,doneCount,overdueCount,progress}]}, upcomingMilestones:[{id,projectId,title,dueDate,status}] }` |
| GET | `/work/tasks` | any member | `?status&priority&projectId&parentTaskId=<uuid>\|top&assignee=me&assigneeUserId&tag&due=open\|overdue\|today\|week\|all&dueFrom&dueTo&search&limit(≤100, default 100)&offset` → `{ data: Task[], pagination }`, ordered by `position` |
| GET | `/work/tasks/:id` | any member (own if staff) | → `Task & { subtasks:[{id,title,status,priority,assignee_user_id,due_date,position}], blocked_by:[{id,title,status}], blocking:[…], related:[…] }` |
| POST | `/work/tasks` | any member (staff: only for themselves) | `{ title, description?, status?, priority?, projectId?, parentTaskId?, dealId?, customerId?, companyId?, assigneeUserId? (default: me), startDate?, dueDate?, estimateMinutes?, actualMinutes?, tags?[≤20], position? }` → `Task` |
| PATCH | `/work/tasks/:id` | as above | any subset of the POST body → `Task` |
| POST | `/work/tasks/:id/move` | assignee or manager | `{ status, index }` (0-based in the target column of the same project) → `Task`. The column is renumbered server-side; use this for drag-and-drop instead of PATCHing `position`. |
| DELETE | `/work/tasks/:id` | owner/admin | → `{ id, deleted: true }` (subtasks, comments, files, links go with it) |
| POST | `/work/tasks/:id/dependencies` | whoever can work the task | `{ dependsOnTaskId, kind?: 'blocks' (default) \| 'relates' }` → `{ task_id, depends_on_task_id, kind, created_at }`. Means "this task is blocked by `dependsOnTaskId`". |
| DELETE | `/work/tasks/:id/dependencies/:dependsOnId` | same | → `{ taskId, dependsOnTaskId, deleted: true }` |
| GET | `/work/tasks/:id/comments` | whoever sees the task | `?limit&offset` → `{ data: [{ id, task_id, parent_comment_id, author_user_id, body, mentions:uuid[], edited_at, created_at }], pagination }`, oldest first |
| POST | `/work/tasks/:id/comments` | whoever sees the task | `{ body, parentCommentId?, mentions?: userId[] (≤20) }` → comment. Mentioned members get a `task_mention` notification; the assignee gets `task_comment`. Non-members in `mentions` are dropped. |
| PATCH | `/work/comments/:id` | author | `{ body, mentions? }` → comment (`edited_at` set; new mentions notified) |
| DELETE | `/work/comments/:id` | author or owner/admin | → `{ id, deleted: true }` |
| POST | `/work/tasks/:id/attachments/upload-url` | whoever can work the task | `{ contentType }` (pdf, jpeg, png, webp, txt, csv, docx, xlsx, pptx, zip) → `{ signedUrl, token, storagePath }`. Then upload the file to `signedUrl` (Supabase `uploadToSignedUrl(storagePath, token, file)`), ≤ 25 MB. |
| POST | `/work/tasks/:id/attachments` | same | `{ storagePath, fileName, contentType, sizeBytes? }` → `{ id, task_id, file_name, content_type, size_bytes, storage_path, uploaded_by, created_at }` |
| GET | `/work/tasks/:id/attachments` | whoever sees the task | → `{ data: Attachment[], pagination }` |
| GET | `/work/attachments/:id/url` | whoever sees the task | → `{ signedUrl, expiresIn: 300 }` (download, original file name) |
| DELETE | `/work/attachments/:id` | uploader or owner/admin | → `{ id, deleted: true }` |
| GET | `/work/projects` | everyone except courier | `?status&customerId&search&limit&offset` → `{ data: (Project & { task_count, done_count, progress })[], pagination }` |
| GET | `/work/projects/:id` | everyone except courier | → `Project` |
| POST | `/work/projects` | owner/admin | `{ name, description?, status?, priority?, color? '#RRGGBB', boardTemplate?, ownerUserId?, customerId?, companyId?, dealId?, budget?, startDate?, dueDate?, tags? }` → `Project` |
| PATCH / DELETE | `/work/projects/:id` | owner/admin | subset → `Project` / `{ id, deleted }` |
| POST | `/work/projects/:id/members` | owner/admin | `{ userId, role?: 'lead'\|'member' }` → `{ project_id, user_id, role, added_at }` (upsert) |
| DELETE | `/work/projects/:id/members/:userId` | owner/admin | → `{ projectId, userId, deleted: true }` |
| GET | `/work/projects/:id/milestones` | everyone except courier | → `{ data: [{ id, project_id, title, due_date, status, completed_at, … }], pagination }` by due date |
| POST | `/work/projects/:id/milestones` | owner/admin | `{ title, dueDate, status? }` → milestone |
| PATCH / DELETE | `/work/milestones/:id` | owner/admin | `{ title?, dueDate?, status? }` → milestone / `{ id, deleted }` |
| GET | `/work/calendar` | any member | `?from=YYYY-MM-DD&to=YYYY-MM-DD` (≤ 93 days) `&mine=true` → `CalendarItem[]` sorted by date: `{ kind:'task', id, title, date, startDate, status, priority, projectId, assigneeUserId, overdue }` \| `{ kind:'milestone', id, title, date, status, projectId }` \| `{ kind:'follow_up'\|'meeting', id, title, date, at (timestamptz), status:'open'\|'done', activityKind, customerId, dealId, assigneeUserId }` |
| GET | `/work/timeline` | any member | `?from&to` (≤ 366 days) `&projectId?` → `{ from, to, projects:[{id,name,color,status,startDate,dueDate}], tasks:[{id,title,projectId,parentTaskId,status,priority,assigneeUserId,startDate,dueDate,estimateMinutes}], milestones:[…], dependencies:[{taskId,dependsOnTaskId,kind}] }`. A task with only one date gets it as both start and due. |
| GET | `/work/workload` | owner/admin/accountant/viewer/sales | → `{ today, weekStart, weekEnd, unassigned, members:[{ userId, role, name, active, inProgress, blocked, overdue, dueThisWeek, estimatedHoursThisWeek, unestimatedThisWeek, onLeaveToday }] }`. The week runs Saturday–Friday. |
| POST | `/work/import` | owner/admin | no body → `{ projects, projectMembers, milestones, tasks, dependencies, comments }` (counts of rows created). Copies the old workspace blobs into the tables once; running it again creates nothing new. It sends no notifications. Call it once per business, then stop syncing those four collections. |

**Error hints** (`error` field of the 4xx body):

| HTTP | hint | When |
|---|---|---|
| 409 | `task_dependency_cycle` | the new "blocked by" link would close a loop |
| 409 | `task_parent_cycle` | a task set as a subtask of its own subtask |
| 403 | `task_field_locked` | a non-manager edits details of a task they didn't create |
| 403 | `comment_locked` | changing a comment's author or task |
| 403 | `import_forbidden` | import by someone who isn't owner/admin |
| 400 | `invalid_range` | calendar range > 93 days, timeline > 366, or `to < from` |
| 400 | `invalid_status` | unknown column in `/move` |
| 400 | `cross_business_reference` | project/customer/company/parent/task from another business |
| 400 | `assignee_not_member` | assignee, project member or owner isn't on the team |
| 404 | `not_found` | task missing or not visible to you (also used by `/move`) |

**Raqimo AI:** read tools `list_tasks` (filters: due, status, priority, project, mine,
tag, search), `tasks_overview`, `list_projects`, `team_workload`. Actions (proposals,
run on `POST /ai/confirm/:id`): `create_task` (project, assignee, start/due date,
estimate), `update_task_status`, `add_task_comment`. Owner/admin, accountant and sales
may propose them.

### social — inbox assignment & SLA (Phase B1) *(class-scoped `BusinessScopeGuard`)*

Page: `social-inbox` (plus a settings panel for rules). New chats are assigned by the
database the moment they arrive (and when a closed chat is reopened by the customer).
"Waiting" = the customer's first message since your last **sent** reply; drafts and
failed sends don't count.

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/social/conversations` | owner/admin/viewer/sales | `?status=open\|closed&platform&unread=true&waiting=true&assigned=me\|none&search&sort=recent\|waiting&limit(≤100)&offset` → `{ data: Conversation[], pagination:{total,limit,offset}, total }`. `sort=waiting` = longest-waiting first. `total` is deprecated (same value). |
| GET | `/social/inbox/stats` | owner/admin/viewer/sales | → `{ open, unassigned, unread, waiting, breached, oldestWaitingSince, byAssignee:[{ userId, open, waiting, breached, oldestWaitingSince }] }` (open chats only) |
| GET | `/social/assignment-rules` | owner/admin/viewer/sales | → `Rule[]` = `{ id, channel_id (null = business default), enabled, strategy, member_ids, prefer_customer_owner, skip_on_leave, sla_minutes, last_assigned_user_id, updated_at }` |
| PUT | `/social/assignment-rules` | owner/admin | `{ channelId?: uuid\|null, enabled?, strategy?: 'round_robin'\|'least_busy'\|'fixed', memberIds: uuid[] (owners/admins/sales, ≤50, in rotation order), preferCustomerOwner? (default true), skipOnLeave? (default true), slaMinutes?: 5–1440\|null }` → `Rule`. One rule per channel plus one default; PUT replaces it. |
| DELETE | `/social/assignment-rules/:id` | owner/admin | → `{ id, deleted: true }` |
| PATCH | `/social/conversations/:id` | owner/admin/sales | unchanged; `assignedUserId` must be an owner/admin/sales member. The new assignee gets a `conversation_assigned` notification. |

**Conversation fields added** (read-only, managed by the database): `waiting_since`,
`last_outbound_at`, `sla_alerted_at`, `assigned_at`; computed in the response:
`waiting_minutes` (null when not waiting). Existing: `window_open`, `window_closes_at`,
`human_agent_until`.

**How a chat gets its owner:** the channel's rule, else the business default; nobody
when there is no enabled rule. People who left the team, lost an inbox role or (with
`skipOnLeave`) are on approved leave today are skipped. With `preferCustomerOwner`, a
known customer goes to their CRM owner if available. `round_robin` rotates in
`memberIds` order; `least_busy` = fewest open chats; `fixed` = the first available.

**SLA:** every 5 minutes, chats waiting longer than the rule's `slaMinutes` send one
`inbox_sla_breached` notification to the assignee (or to owner/admins if unassigned).
The next sent reply resets it. Notification `data`: `{ route:'inbox', entity_id:<conversation id>, action:'open_conversation' }`.

**Error hints**

| HTTP | hint | When |
|---|---|---|
| 400 | `window_closed` | WhatsApp free-text reply > 24 h after the customer's last message (send a template) |
| 400 | `human_agent_window_closed` | Messenger/Instagram reply > 7 days after the customer's last message |
| 400 | `assignee_not_member` | assigning to someone who isn't owner/admin/sales here |
| 400 | `assignment_rule_empty` | an enabled rule with no people |
| 403 | `conversation_field_locked` | trying to change waiting/SLA/identity fields directly |

**Raqimo AI:** read `inbox_overview`; action `assign_conversation` (owner/admin/sales).

### social — Meta connect & channel health (Phase B2)

Page: `social-channels`.

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/social/status` | owner/admin/viewer/sales | adds `embeddedSignup: { available, appId, configId, graphVersion }` (public values for the JS SDK) and per channel `last_error_code`, `last_checked_at`, `webhook_subscribed` (true/false/null = unknown), `needs_reconnect` |
| GET | `/social/connect-url` | owner/admin | unchanged → `{ url }` (Facebook Login for Business) |
| POST | `/social/whatsapp/embedded-signup` | owner/admin | `{ code, wabaId, phoneNumberId, pin? (6 digits) }` → `{ channelId, platform:'whatsapp', name, handle, webhookSubscribed }` |

**Embedded Signup flow (web):** show the button only if `status.embeddedSignup.available`.
Load the Facebook JS SDK with `appId` and `graphVersion`, listen for `message` events from
`https://www.facebook.com` whose `data.type === 'WA_EMBEDDED_SIGNUP'` and `event === 'FINISH'`
(take `data.waba_id` and `data.phone_number_id`), then call
`FB.login(cb, { config_id: configId, response_type: 'code', override_default_response_type: true, extras: { setup: {}, sessionInfoVersion: '3' } })`.
POST the `authResponse.code` with both ids. If the response is `number_not_registered` and the
number already had a two-step PIN, ask the owner for it and POST again with `pin`.

**OAuth callback redirect** (`/?meta=…` on the web): `connected&added=N[&inuse=M]`, `cancelled`,
`not_configured`, `expired`, `forbidden`, or `failed&reason=<legacy>&why=<slug>` (`reason` is
`meta_<code>` / `token_key` / `db` / `unknown`, kept for the current web; prefer `why`).

**Channel health:** the API probes every channel daily. On an auth/permission failure (or
when a send fails for that reason) the channel becomes `status:'error'` with
`last_error_code` and a readable `last_error`. Owners/admins get one `channel_error`
notification per new problem, and `channel_token_expiring` 7 days before a personal-login
WhatsApp token expires. Notification `data`: `{ route:'social_channels', entity_id:<channel id>, action:'reconnect_meta', reason? }`.
A healthy probe or reconnect clears the error.

**Reason slugs** (`code` in 4xx bodies, `last_error_code`, `why`):

| slug | Meaning | `needs_reconnect` |
|---|---|---|
| `token_expired` | Meta login expired or was revoked | yes |
| `permission_missing` | a permission was declined or removed | yes |
| `account_locked` | WhatsApp account locked by Meta | yes |
| `number_not_registered` | WhatsApp number not registered for Cloud API | yes |
| `blocked_by_meta` | temporary policy block | no |
| `rate_limited` | Meta rate limit, try later | no |
| `window_closed` | WhatsApp 24 h window closed (send a template) | no |
| `recipient_unavailable` | the customer can't receive messages | no |
| `not_a_test_recipient` | app in test mode, number not a tester | no |
| `invalid_request` / `meta_error` | anything else | no |
| `number_not_in_account` | (embedded signup) number isn't in the picked WABA | — |
| `channel_in_use` | (embedded signup) number is linked to another Raqimo business | — |
| `meta_not_configured` | server has no Meta / Embedded Signup config | — |
| `send_failed` | (send) network error, not from Meta | — |

`POST /social/conversations/:id/messages` and `/template` failures now return these slugs as `code`
(previously a plain message).

**Raqimo AI:** read `social_channels` (connected channels, health, reconnect reason).

### social — Lead Ads & attribution (Phase B3)

Pages: `social-publishing` (ads tab), `crm-leads` (lead drawer "Came from"), `home`.

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/social/ads/attribution` | owner/admin/accountant | `?from=YYYY-MM-DD&to=YYYY-MM-DD&group=source\|campaign\|ad` (default: last 30 days, `source`; max 1 year) → `{ from, to, group, currency, rows: [...], totals: { leads, qualified, converted, deals, won, wonValue, revenue, spend, roas } }` |
| GET | `/social/ads/insights` | owner/admin/accountant | unchanged shape; `attribution[]` now comes from the same SQL report (`{ source, leads, qualified, wonValue, revenue }`) |

**Row:** `{ key, name, leads, qualified, converted, deals, won, wonValue, revenue, winRate, spend, clicks, metaLeads, costPerLead, roas }`.
`key` is the source slug, the Meta campaign id or the ad id (`null` = leads with no campaign/ad).
`spend`/`clicks`/`metaLeads`/`costPerLead`/`roas` are `null` except when grouping by campaign.

**Formula (computed in Postgres, `marketing_attribution`):**
- cohort = contacts created in the period (Cairo dates) that have a source or a lead status;
- `wonValue` = Σ value of the cohort's won deals in the business currency;
- `revenue` = Σ total of the cohort's invoices (not draft/void/cancelled, business currency) issued on or after the contact's first ad touch;
- `spend` = Σ daily campaign spend in the period, only for ad accounts in the business currency (synced daily, last 3 days refreshed);
- `costPerLead` = spend ÷ leads; `roas` = revenue ÷ spend.

**Source slugs:** `facebook_ads`, `instagram_ads`, `whatsapp_ads` (click-to-WhatsApp), plus the organic
`whatsapp` / `facebook` / `instagram` chats and anything typed by hand. A chat lead that arrives from an ad is
upgraded from `whatsapp` to `whatsapp_ads`.

**Contact fields (read-only, set by Raqimo from Meta)** on `/customers` rows: `source_campaign_id`,
`source_campaign`, `source_adset_id`, `source_ad_id`, `source_ad`, `source_touch_at` (first ad touch;
editing them → 403 `attribution_locked`), and `phone_key` (normalised phone used for dedupe).
New deals without a `source` inherit the contact's.

**Lead Ads in seconds:** the webhook claims the lead id (Meta retries never duplicate), matches an
existing contact by phone or email, otherwise creates a `lead`, assigns an owner with the inbox
assignment rule (contact owner first), and books a `follow_up` "Call … — new ad lead" due in
15 minutes for that owner (`followup_assigned` notification). The business owner also gets `lead_ad`.

**Raqimo AI:** read `lead_sources` (the report above, by source/campaign/ad).

### crm — lead score, deal → project, CRM alerts (Phase B4)

Pages: `crm-leads`, `crm-deals`, `crm-followups`, `home`.

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/customers` | (unchanged) | adds `sort=score` (highest first, unscored last) and `band=hot\|warm\|cold` |
| POST | `/crm/deals/:id/project` | owner/admin | `{ name?, boardTemplate? (general/software/marketing/client/personal, default client), startDate?, dueDate? }` → `{ created, project }`. Idempotent: a deal that already has a project returns it with `created:false`. 409 `deal_lost`, 404 `not_found`, 400 `invalid_range` |

**Lead score (read-only on contact rows):** `lead_score` (0–100, `null` unless lead/prospect),
`lead_score_band` (`hot` ≥ 70, `warm` 40–69, `cold` < 40), `lead_score_reasons`
`[{ factor: source|recency|engagement|value|status, points, en, ar }]`, `lead_scored_at`.
Editing them → 403 `score_locked`. Rules (all in Postgres, `crm_lead_score_compute`):

| Factor | Points |
|---|---|
| Source (≤ 25) | referral 25 · ad (`*_ads`) 20 · website 18 · chat (`whatsapp`/`facebook`/`instagram`) 15 · other 10 · unknown 0 |
| Recency (≤ 20) | latest of created / contacted / done activity / inbound chat: ≤ 1 day 20 · ≤ 7 days 14 · ≤ 30 days 6 · older 0 |
| Engagement (≤ 35) | chat reply in 14 days +15 · logged calls/messages 1–2 +6, 3+ +12 · meeting held +8 · status qualified +10 |
| Value (≤ 20) | open deal +8 · estimate/open deal ≥ average won deal (last 365 days) +12, else any value +6 |
| Unqualified | score 0, `cold` |

Re-scored when the lead, its activities, deals or chat change, and daily (recency decays).

**Deal → project:** carries customer, the customer's company, deal owner (project lead + member),
budget = deal value, due = expected close (if after the start), and logs a note on the deal.

**Alerts (daily job, `crm_daily_sweep`):**
- `deals_stale` — open deals with no stage/value/date/owner change and no activity for 14 days
  (`deals.last_activity_at`, read-only). One alert per stale spell, to the deal owner, or owner/admins
  if nobody owns it. `data: { route:'deals', action:'open_stale_deals' }`.
- `followups_overdue` — follow-ups overdue 2+ days escalate once to owner/admins (assignees keep
  the daily `followups_due`). `data: { route:'followups', action:'open_overdue_followups' }`.

**Raqimo AI:** read `hot_leads` (by score with reasons); action `start_project_from_deal`
(owner/admin, confirm first).

### recurring-invoices — Recurring invoices (Phase C1)

Pages: `invoices` (Recurring tab), `new-invoice` ("Repeat this invoice").

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/recurring-invoices` | owner/admin/accountant/viewer | `?status=active\|paused\|ended&customerId&search&limit&offset` → `{ data, pagination }`, next run first; rows include `customer` |
| GET | `/recurring-invoices/:id` | same | row + `invoices[]` it issued (latest 24: `id, invoice_number, status, total, currency, issue_date, due_date, recurring_period`) |
| POST | `/recurring-invoices` | owner/admin/accountant | `{ customerId, name, items[] (same as invoice items), frequency: weekly\|monthly\|quarterly\|yearly, intervalCount? (1–12), startDate (today or later), endDate?, maxOccurrences?, issueAs?: sent\|draft (default sent), dueDays? (default 14), currency?, vatRate?, discountAmount?, notes? }` |
| PATCH | `/recurring-invoices/:id` | owner/admin/accountant | any create field, or `status: paused\|active` (resume skips missed periods; no back-fill) |
| DELETE | `/recurring-invoices/:id` | owner/admin/accountant | invoices already issued stay |

**Row (read-only fields):** `occurrences`, `next_run_date`, `status` (`ended` after `endDate` or `maxOccurrences`),
`last_invoice_id`, `last_run_at`, `last_error` (a readable reason, e.g. the free-plan limit).
**Schedule:** occurrence *k* = `startDate` + *k* × step, so a monthly schedule from Jan 31 issues on Feb 28, Mar 31….
The start date is fixed after the first invoice (409 `recurring_started`); an ended schedule can't be reopened
(409 `recurring_ended`); bad lines → 400 `recurring_invalid_items`.

**Issuing:** the daily job creates each due invoice through the same database path as a person
(totals, VAT, numbering, free-plan limit), with `issue_date` = the period date and `due_date` = period +
`dueDays`. Invoices carry `recurring_id` + `recurring_period`, unique, so a period is never billed twice.
`sent` invoices get a `sent` timeline event (channel `system`). Owner/admins get
`invoice_recurring_created` (`data: { route:'invoices', entity_id:<invoice>, action:'open_invoice' }`) or
`invoice_recurring_failed` once per new error (`route:'recurring_invoices', entity_id:<schedule>`).
Filter invoices by schedule with the invoice's `recurring_id`.

**Raqimo AI:** read `recurring_invoices`; actions `create_recurring_invoice`, `set_recurring_invoice_status`
(owner/admin/accountant, confirm first).

### invoice-reminders — Automatic payment reminders (Phase C2)

Pages: `invoices` (Reminders settings + log), customer drawer (opt-out), Automations (`reminderRules`).

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/invoice-reminders/settings` | owner/admin/accountant/viewer | the row, or defaults `{ enabled:false, offsets:[-3,0,3,7,14], channels:['email'], language:'ar', whatsapp_channel_id:null, whatsapp_template:null, whatsapp_language:'ar', min_balance:0 }` |
| PUT | `/invoice-reminders/settings` | owner/admin/accountant | any of `{ enabled, offsets (1–8 distinct days, -30…90), channels: email\|whatsapp, language: ar\|en, whatsappChannelId, whatsappTemplate (approved template name), whatsappLanguage (e.g. ar, en_US), minBalance }` → row. 400 `reminder_invalid_offsets` / `reminder_invalid_channels` / `reminder_whatsapp_incomplete` |
| GET | `/invoice-reminders` | owner/admin/accountant/viewer | `?status=pending\|sent\|failed\|skipped&invoiceId&channel&limit&offset` → `{ data, pagination }`, newest first, rows include `invoice{ invoice_number, total, amount_paid, currency, due_date, customer }` |
| PATCH | `/customers/:id` | (unchanged) | `paymentReminders: false` opts the customer out |

**Which invoices:** `sent` / `partial` / `overdue` with a due date and a balance above `minBalance`, customer
not opted out. Offsets are days from the due date (`-3` = 3 days before, `0` = due day, `7` = a week late).
The daily job sends the latest offset reached in the last 2 days (a missed run still sends; never two at once),
once per invoice × offset × channel.
**Log row:** `{ offset_days, channel, status, recipient, error, created_at, sent_at }`. `error` slugs:
`no_email`, `no_phone` (skipped), `email_not_sent`, `whatsapp_not_configured`, `send_failed`, or a Meta
reason (`template_*`/`window_closed`/`token_expired`… see B2).
**Email:** from Raqimo, reply-to the business email, in the settings language, with the public invoice link.
**WhatsApp:** an approved template sent from the chosen number into the customer's chat (replies land in the
inbox). Body parameters in order: `{{1}}` customer name, `{{2}}` invoice number, `{{3}}` amount due with
currency, `{{4}}` due date, `{{5}}` invoice link.
Each sent reminder adds a `delivered` timeline event (`channel` email/whatsapp, `meta.reminder = true`).

**Raqimo AI:** read `payment_reminders`; action `set_customer_reminders` (owner/admin/accountant).

### expense-budgets — Budgets & unusual spend (Phase C3)

Pages: `expenses` (Budgets tab, "unusual" badge), `finance-analytics`.

| Method | Path | Roles | Body / query → response |
|---|---|---|---|
| GET | `/expense-budgets` | owner/admin/accountant/viewer | `?month=YYYY-MM-DD` (any day of the month; default this month) → `{ month, currency, daysInMonth, daysElapsed, budgets: [{ id, category (null = all spending), amount, alertPct, active, spent, remaining, pct, forecast, status: ok\|on_track_to_exceed\|warning\|exceeded }], unbudgeted: [{ category, spent }] }` |
| POST | `/expense-budgets` | owner/admin/accountant | `{ category? , amount, alertPct? (50–100, default 80), active? }`; one budget per category (case-insensitive) → 409 on a duplicate |
| PATCH | `/expense-budgets/:id` | owner/admin/accountant | `{ amount?, alertPct?, active? }` (changing amount/alert lets this month alert again) |
| DELETE | `/expense-budgets/:id` | owner/admin/accountant | |
| GET | `/expenses` | (unchanged) | adds `unusual=true\|false` |

**Rules (Postgres):** budgets are monthly and count only expenses in the business currency, matched by
category case-insensitively. `forecast` = spent ÷ days elapsed × days in month. Category names are
lowercased in `unbudgeted`.
**Alerts (owner/admins, once per budget per month per level):** `budget_warning` when an expense brings
the month to `alertPct`, `budget_exceeded` past 100 % (`data: { route:'budgets', entity_id:<budget>, action:'open_budgets' }`).
Only expenses dated in the current month alert. The person who added the expense is not notified (they see it).
**Unusual expense:** on insert, `expenses.unusual = { median, ratio, sample }` when the amount is ≥ 3 × the
category's median over the last 180 days (5+ earlier expenses, business currency); read-only. Owner/admins get
`expense_unusual` (`route:'expenses', entity_id:<expense>`).

**Raqimo AI:** read `budget_status`, `unusual_expenses`; action `set_budget` (owner/admin/accountant).

---

### reports — Tax & income reports (Phase C4)

| Method | Path | Roles | Description |
|--------|------|-------|-------------|
| GET | `/reports/profit-loss` | viewer+ | Profit & Loss: `{ period, currency, revenue:{gross,discounts,net,vat_collected,invoice_count}, expenses:{total,by_category}, operating_profit }` |
| GET | `/reports/eta-readiness` | viewer+ | ETA e-invoice readiness: `{ ready, missing_fields:[{field,label}], invoice_stats:{total,with_vat,with_buyer_tax,currency_egp} }` |
| GET | `/reports/vat-summary` | viewer+ | Enhanced: now includes `input_vat` (from expenses), `net_vat = output_vat − input_vat` |

Query params for `profit-loss`: `from` / `to` (YYYY-MM-DD) or `period` (month / 30d / quarter / ytd / all).

**VAT summary (enhanced):**
```json
{
  "period": { "from": "2026-12-01", "to": "2026-12-31" },
  "output_vat": 378,  // from invoices
  "input_vat": 70,    // from expenses with vat_amount > 0
  "net_vat": 308,     // output − input (owed to ETA)
  "taxable_base": 2700,
  "invoice_count": 3,
  "currency": "EGP"
}
```

**Raqimo AI:** read `profit_loss`, `eta_readiness`. Both are read-only.

---

### hr — Payroll basics (Phase E)

**Schema additions:**
- `employees.base_salary` (numeric, nullable), `employees.pay_cycle` (`monthly`/`biweekly`/`weekly`, nullable), `employees.bank_account` (text, nullable).
- `payslips` table: `id`, `business_id`, `employee_id`, `period_month` (YYYY-MM), `gross`, `deductions`, `net` (generated), `notes`, `paid_at`, `created_by`. Unique per `(business_id, employee_id, period_month)`.
- RLS: owner/admin manage all; employee sees only their own payslips.

| Method | Path | Roles | Description |
|--------|------|-------|-------------|
| GET | `/hr/employees/:id/payslips` | viewer+ (RLS: own only unless admin) | Payslips for one employee |
| POST | `/hr/payslips` | admin | Create a payslip for an employee |
| GET | `/hr/payroll/summary` | admin | All active employees with gross/net for the month (`?month=YYYY-MM`) |

**PATCH `/hr/employees/:id`** now accepts `baseSalary`, `payCycle`, `bankAccount`.

**Error hints:** `payslip_deductions_exceed_gross` → 400.

**Raqimo AI:** read `payroll_summary` (admin only).

---

### commerce — Stock operations hardening (Phase D)

| Method | Path | Roles | Description |
|--------|------|-------|-------------|
| GET | `/commerce/stock/low` | viewer+ | Products at or below their reorder level |
| GET | `/commerce/orders` | viewer+ | Orders with status, customer, items summary, total |

**Schema addition:** `products.allow_negative_stock` (boolean, default `false`).  
When `track_stock = true` and `allow_negative_stock = false`, inserting a `stock_movements` row that would take `stock_qty` below zero raises HTTP 409 (`stock_insufficient`).

**Raqimo AI:**
- READ: `list_orders`, `low_stock`
- ACTION: `adjust_stock` (owner, admin, staff) — positive `qty_change` adds stock (`purchase`/`return`), negative removes it (`adjustment`).

---

### ai — Intelligence history and stored insights (Phase F)

**`GET /ai/history`** (roles: owner, admin, accountant, viewer)  
Paginated list of AI proposals (confirmed, rejected, failed, expired).

Query params: `page` (default 1), `limit` (default 20, max 100), `status` (optional: `pending|executing|executed|failed|expired|rejected`).

Response:
```jsonc
{
  "total": 42,
  "page": 1,
  "limit": 20,
  "items": [
    {
      "id": "uuid",
      "tool": "create_invoice",
      "status": "executed",
      "arguments": { /* the prepared proposal args */ },
      "createdAt": "ISO",
      "executedAt": "ISO | null",
      "expiresAt": "ISO"
    }
  ]
}
```

**`ai_insights` table** (new, Phase F)  
Stores the most recent insight per `(business_id, kind)` — deduplicated by upsert.  
Written server-side (service-role) whenever `GET /ai/insights` is called.  
Read by business members via `GET /ai/insights` (same response shape as before — computed live, stored as a side-effect).  

Schema: `kind, severity, tone, title_en, title_ar, body_en, body_ar, action_type, action_target_id, metric_key, metric_value, metric_currency, generated_at`.  
Unique: `(business_id, kind)`.

## Changelog

> Breaking/semantic changes clients must act on. Newest first.

- **App day and notification choices (2027-01-03)** — `GET /workspace/day`; `GET/PATCH /notifications/preferences` (`profiles.notification_prefs`). Switches kept only on the phone had no effect: move them here.
- **AI intelligence history and stored insights (Phase F, 2026-12-15)** — `GET /ai/history` (paginated `ai_tool_calls` list); `ai_insights` table (deduplicated per `business_id+kind`, upserted on `GET /ai/insights` fetch).
- **HR payroll basics (Phase E, 2026-12-15)** — `employees.base_salary/pay_cycle/bank_account`; `payslips` table; `GET /hr/employees/:id/payslips`; `POST /hr/payslips`; `GET /hr/payroll/summary`; `payroll_summary` RPC; AI read `payroll_summary`.
- **Stock ops hardening (Phase D, 2026-12-15)** — `products.allow_negative_stock`; stock guard raises 409 `stock_insufficient`; AI actions: `adjust_stock` (staff+); AI reads: `list_orders`.
- **Reports & Tax (Phase C4, 2026-12-15)** — `GET /reports/profit-loss`; `GET /reports/eta-readiness`;
  `GET /reports/vat-summary` now includes `input_vat` and `net_vat`; `expenses.vat_amount` column added.
- **Expense budgets (Phase C3, 2026-12-15)** — `/expense-budgets`; read-only `expenses.unusual`;
  `/expenses?unusual=`; notification types `budget_warning`, `budget_exceeded`, `expense_unusual`.
- **Payment reminders (Phase C2, 2026-12-15)** — `/invoice-reminders` (settings + log); customers gain
  `payment_reminders` (PATCH `paymentReminders`); reminder sends appear on the invoice timeline as
  `delivered` with `meta.reminder`.
- **Recurring invoices (Phase C1, 2026-12-15)** — `/recurring-invoices` CRUD; invoices gain
  `recurring_id` / `recurring_period`; notification types `invoice_recurring_created`,
  `invoice_recurring_failed`.
- **CRM gaps (Phase B4, 2026-12-15)** — `POST /crm/deals/:id/project`; `/customers?sort=score&band=`;
  read-only `lead_score*` on contacts and `last_activity_at` on deals; notification types
  `deals_stale`, `followups_overdue`.
- **Lead attribution (Phase B3, 2026-12-15)** — `GET /social/ads/attribution`; read-only `source_*`
  first-touch fields and `phone_key` on contacts (403 `attribution_locked` on edit); new source
  slug `whatsapp_ads`; `/social/ads/insights` `attribution[]` adds `revenue`; ad leads now get an
  owner and a follow-up due in 15 minutes.
- **Meta connect hardening (Phase B2, 2026-12-15)** — `POST /social/whatsapp/embedded-signup`;
  channel health fields + `needs_reconnect` in `/social/status`; send/template failures carry a
  reason slug as `code`; callback failures add `why=<slug>`. Notification types `channel_error`,
  `channel_token_expiring` (route `social_channels`).
- **Inbox assignment + SLA (Phase B1, 2026-12-15)** — `GET /social/conversations` now returns
  `{ data, pagination, total }` (search runs in the database across all pages; `total` is
  deprecated), supports `waiting`, `sort=waiting`, `offset`. Reply-window errors now carry
  `code` `window_closed` / `human_agent_window_closed`. New notification types
  `conversation_assigned`, `inbox_sla_breached` (route `inbox`).
- **Work on real tables (Phase A, 2026-12-15)** — tasks gain `cancelled` status and
  `none` priority; projects gain `archived`. New `/work/*` endpoints (see **work** above)
  replace the `projects`, `milestones`, `tasks`, `comments` workspace collections. Clients
  must treat both `done` and `cancelled` as closed. Notification types `task_mention` and
  `task_comment` added (route `tasks`, `entity_id` = task id).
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

## Client start-up order (web and mobile)

1. Sign in with Supabase Auth and keep the JWT.
2. `GET /businesses` with only the JWT. Pick the last used business, or the first one.
3. `GET /workspace/context` with `x-business-id`: modules, role and `canWrite` decide the menu, the home page and the buttons.
4. Only now open pages. A business call without `x-business-id` answers `400 business_required`; treat it as "still loading", never as an error page.
5. App home, one call: `GET /workspace/day`. Shaped by business type and role, so clients keep no list of their own:
   `{ date, businessType, role, currency, words: { customers, product, products, orders }, tiles: [{ id, label, value, kind: money|count, route }], actions: [{ id, label }], next: [attention items], now: { clock: { state, onBreak, shift, workMode }, task, stop, till } | null, missing: [] }`.
   Every label is `{ en, ar }`. `now` is for employee roles only. A part that failed is named in `missing` and left out: say so, never show 0.
   Actions: `sell, new_invoice, new_expense, new_order, new_proposal, new_lead, new_customer, new_task, receive_stock`; hide one the client does not know.
6. Morning view on the web: `GET /reports/home?period=today` (compared with the same weekday last week), `GET /notifications/attention` (the one to-do list: money, orders, stock, leads, tasks, leave), `GET /workspace/today` (counts for employee roles).
