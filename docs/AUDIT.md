# Raqimo Backend — Production Readiness Audit

**Branch:** `feat/backend-production-ready` (from `feat/production-completion`)
**Date:** 2026-10-02
**Live project:** `ylyxhzzwiyetkujwhflk` (eu-west-1, PG17, healthy)
**Baseline:** `tsc --noEmit` clean · `jest` 88/88 pass (10 suites) · build not yet re-run

Produced by three parallel read-only discovery passes (data-platform, domain-api,
qa-security). Nothing in this document was trusted from comments; every finding is
anchored to source. Detailed per-domain reports live in the session scratchpad.

---

## 0. The one insight that connects everything

Production's `schema_migrations` tops out at `20260928204347 home_analytics`. **The
three hardening migrations (`20261001000100/200/300`) have never been applied to
prod.** Independently, the "paid 828%" home number is *impossible* under the SQL in
those unapplied migrations (they clamp `least(100, …)`). Therefore prod is running
**older function bodies**, and defect #3's worst symptom is a deployment gap as much
as a code gap. The metrics fix and the migration rollout are the same work.

Compounding it: prod migration history has **drifted** (round vs real-clock
timestamps; `reconcile`/`fcm_token`/`delete_own_account` absent from
`schema_migrations`). `supabase/repair_migration_history.sql` must be run (owner,
manual) **before** any `db push`, or applied migrations replay.

---

## 1. The six known defects — root cause confirmed

| # | Defect | Confirmed root cause | Owner file(s) |
|---|--------|----------------------|---------------|
| 1 | Vercel preview fails in 2s | `vercel.json` `functions` block keyed on TS source `src/main.ts`, invalid for the NestJS preset → `includeFiles` never applies → Chromium + fonts never ship | `vercel.json`, `package.json` (DP) + `invoice-pdf.service.ts` loader (DA) |
| 2 | Invoice PDF fails | Remote logo `<img>` gates `page.setContent(waitUntil:'load', 15s)`; slow/unreachable storage → render throws 503 (authed+public, web+mobile) | `invoice-pdf.service.ts:41,283` |
| 3 | Home numbers wrong / 828% | (a) prod runs old SQL (see §0); (b) **definitional**: `revenue`=invoices *issued* in period but `collected`/`net_profit`=cash *received*, and `collection_rate` is paid-ratio of *issued* → a month with payments but no new invoices = "Revenue 0 + Net profit 4,560 + Collection 0%" | `reports.service.ts` + `home_kpis`/`home_analytics`/`business_summary` SQL (`20261001000100:716-845`); consumed by `ai.service.ts`, `insights.service.ts` |
| 4 | Timeline problems | Returns raw enum types (`pdf_downloaded`, `link_opened`) unmapped; dedup is per-IP/10-min so refreshes + IP changes pile up duplicate "viewed" rows; owner preview can be counted | `invoices.service.ts:349` (read), `public.controller.ts:145` (write), `log_invoice_event` SQL (`20261001000100:632-678`) |
| 5 | Notifications | Unread count derived from capped `.limit(100)` feed page not a COUNT → badge ≠ list; emoji in persisted+pushed titles; no per-event once-only guarantee | `notifications.service.ts:155-163` |
| 6 | Old data shape | **Confirmed in live data:** 2 payments (7,752 EGP) on void invoices; 2 void invoices with `amount_paid>0`. New analytics exclude these; raw `amount_paid` readers don't | repair migration (DP) |

---

## 2. Security findings (qa-security)

- **S1 (HIGH)** — Paymob reads `plan` + `business_id` from HMAC-**unprotected** `extras`/`payment_key_claims.extra` (`billing.service.ts:107-109`); HMAC signs only `amount_cents`/`order.id`/… (`paymob.service.ts:114-119`). Tampered `extras.plan` passes HMAC → plan upgrade; no check signed `amount_cents == PLANS[plan].amountCents`. **Must fix before `PAYMOB_ENABLED=true`.** Source plan/business_id/amount from the server-stored pending `payment_transactions` row keyed by the signed reference.
- **S2 (MED)** — Webhook not fully idempotent on success-replay / concurrent retry (`billing.service.ts:116-174`).
- **S3 (MED)** — `admin()` (service-role) used in the **unauth** public controller for owner-preview detection (`public.controller.ts:133,136`). → move behind a `SECURITY DEFINER` RPC.
- **S4 (MED)** — CORS reflects **any** `*.vercel.app` origin (`bootstrap.ts:66`); limited by `credentials:false`. Tighten to our own previews.
- **S5 (LOW)** — `@Roles()` is exact-match; `ROLE_RANK` is dead code (`business-scope.guard.ts:66-81`). Future lockout trap.
- **Roles bug (HIGH, domain)** — `products.controller.ts:98-100` duplicate/contradictory `@Roles` on delete → effectively allows `accountant` despite "owner, admin" intent.
- **Unguarded writes** — `businesses.controller` PATCH + logo writes (bank fields) have no `BusinessScopeGuard`/`@Roles`; confirm RLS restricts UPDATE to owner/admin (DP to verify policy).
- **No committed secret** — `.env*` gitignored, clean history; only `.env.example` tracked. Nothing to rotate.
- **Verified-good (do not re-flag):** JWKS RS256 auth guard (aud=authenticated, cached); tenant guard uses `forUser`/RLS; Paymob HMAC `timingSafeEqual` verified-before-use; cron secret timing-safe; **no SSRF** (no user URL fetched; logo allowlisted to own storage; receipts path-prefixed signed URLs); **no PostgREST injection** (`searchTerm()` strips filter chars); no secrets logged/returned; exception filter strips internals.

### `admin()` call-site audit (24 sites)
Allowed per CLAUDE.md: billing webhook, jobs. Defensible given RLS design but **off the rule text**: team writes (role-gated), support (unauth), audit log, billing pending-insert, notifications self-scoped paths, **public owner-preview (S3 — fix)**. No `admin()` leaks cross-tenant data to a user. **Action:** fix S3; reconcile CLAUDE.md's "two places only" wording with the justified exceptions (lead decision).

---

## 3. Database & platform (data-platform)

**Migration safety:** the 3 hardening migrations are idempotent + non-destructive and apply both from-scratch and on top of prod — **after** `repair_migration_history.sql`. Function redefinitions are signature-compatible (no return-type errors). **Semantic change to broadcast:** hardening redefines Home `collected` from paid-invoice basis → **cash basis** (Σ payments excl. void). Clients must be told; goes in API_CONTRACT changelog + METRICS.md.

**Enum landmine:** authoritative `invoice_status` = `draft,sent,partial,paid,overdue,void`. But `schema.sql:34` snapshot says `cancelled` (stale) and several SQL functions predicate on `status not in ('void','draft','cancelled')` where `'cancelled'` is **not a valid label** (`production_hardening.sql:157,726,745,909`) → dead/erroring predicates. Canonicalize on `void`; assert live-enum == TS list. `notification type` is **free-text, no enum/CHECK** — needs a canonical TS union + CHECK + doc.

**Advisors — SECURITY:** `rls_no_policy` ×4 (INFO), mutable `search_path` ×3 (WARN), anon-exec `SECURITY DEFINER` ×25 + authenticated-exec ×26 (the hardening migration §12 is meant to cure these — re-run after deploy), leaked-password protection off ×1 (dashboard setting).
**Advisors — PERFORMANCE:** unindexed FKs ×12, `auth_rls_initplan` ×7, unused_index ×6, **multiple_permissive_policies ×88** (legacy "owner manages own X" overlapping new `_read`/`_write`), duplicate_index ×1 (invoices). Hardening adds only 5 hot-path indexes; the rest is net-new remediation for this pass.

**Observability:** `request-context.middleware.ts` gives per-request `X-Request-Id` + one JSON access line; `/health` returns 503 on DB-down. Gaps: no external error reporting; JSON wrapped in Nest log prefix. `query_logs` MCP call failed ("postgres_logs does not exist") — **7-day error log not yet captured; retry with correct source.**

**Test harness:** `supabase/tests/run.sh` + `01/02/03` are runnable and strong (RLS/money/void-payments/reports) but are **psql assertion scripts, not true pgTAP**, and CI runs **postgres:16 vs prod PG17**. Missing: storage RLS, grant-lockdown breadth, installment/AI-expiry RPCs.

---

## 4. Endpoint ↔ client coverage (domain-api)

**Missing endpoints: 0.** Every web (`raqimo-web/src/lib/api.ts`, ~60 calls) and mobile datasource call resolves to a real route. Mismatches are capability drift, not gaps:
- Mobile pays via `POST /payments` (skips installment/remainder flow) while web uses `/invoices/:id/pay`.
- Mobile Home on v1 `/reports/home-dashboard`; web on v2 `/reports/home` (same numbers now). **Backward-compat: keep v1 shape working.**

**Clean / good:** error envelope matches `{statusCode, code, message, requestId}` (+path,timestamp); global `whitelist + forbidNonWhitelisted + transform`; AI proposal→confirm flow solid (atomic `executing` claim, executes via domain services under caller JWT, per-plan daily limits, bilingual) — gap: `parseInvoice` has no deterministic fallback when GROQ is down. Billing fails cleanly while `PAYMOB_ENABLED=false`.

---

## 5. Environment reality (lead)

| Capability | Status |
|---|---|
| `gh` auth (push + PR) | ✅ hakemm663 |
| Supabase MCP read-only prod | ✅ |
| Docker daemon (local `supabase start` + e2e) | ✅ (started this session) |
| `supabase` / `vercel` CLIs | ✅ installed |
| **Vercel auth + project link** | ❌ logged out, repo unlinked — **gates hosted preview, env vars, smoke-vs-preview** |

e2e is feasible via a **test RSA keypair + local JWKS** (keeps RLS real, drops the GoTrue dependency). `openapi.json` is generated on boot (`bootstrap.ts:81-116`) but has **no standalone script**. `docs/API_CONTRACT.md`, `docs/METRICS.md`, `docs/QA_REPORT.md` do not exist yet.
