# Raqimo Backend — QA & Security Report

**Branch:** `feat/backend-production-ready` · **Phase:** BUILD (Wave-1)
**Owner:** qa-security · **Date:** 2026-10-02

Companion docs: `docs/METRICS.md` (KPI contract), `docs/API_CONTRACT.md`
(endpoints + enums + changelog), `docs/AUDIT.md` (discovery).

---

## 1. What shipped this wave

| Deliverable | Location | State |
|---|---|---|
| Canonical KPI contract | `docs/METRICS.md` | Done — authoritative. |
| API contract skeleton | `docs/API_CONTRACT.md` | Done — endpoint/enum/pagination/changelog authoritative; bodies filled over time. |
| e2e harness | `test/jest-e2e.json`, `test/setup-e2e.ts`, `test/support/*` | Done — boots real config, fetch-driven, no supertest dep. |
| Test-auth module (RSA + JWKS + mint) | `test/auth/*` | Done — proven in isolation. |
| Security tests (no stack) | `test/security/*` | Done — 40 tests green. |
| Wave-2 stack suites (gated) | `test/e2e/*`, `test/seed/*`, `test/bootstrap/*` | Scaffolded + gated (`E2E_STACK=1`). |
| Headless OpenAPI generator | `scripts/generate-openapi.ts` | Done — emits valid OpenAPI 3.0 (81 paths, 32 schemas). |
| Wave-2 runbook | `test/README.md` | Done. |

---

## 2. Test coverage

**Existing unit specs:** 88/88 pass (unchanged, kept green).

**New Wave-1 e2e/integration (no live stack): 40 pass, 13 Wave-2 skipped.**

| Suite | Proves |
|---|---|
| `auth/test-auth.e2e-spec.ts` | keypair singleton; RS256 public JWK (no private leak); mint→verify; forgery/expiry/aud rejection; JWKS served over HTTP + remote-fetch verify. |
| `security/auth-guard.e2e-spec.ts` | the **production** `SupabaseAuthGuard` accepts validly-minted tokens and rejects missing/malformed/expired/forged/wrong-aud; `@Public()` bypass works. Real signature verification, no DB. |
| `security/throttler.e2e-spec.ts` | 429 past a route's `@Throttle` limit (10 & 5); per-caller keying; 429 surfaced as `too_many_requests` envelope. |
| `security/cors.e2e-spec.ts` | allow-list policy fn (exact origin, vercel preview, no-origin, reject, anchored look-alike, clean reject-not-throw) + live preflight ACAO behaviour. |
| `security/exception-filter.e2e-spec.ts` | full envelope `{statusCode, code, message, requestId, path, timestamp}`; status→code mapping; slug pass-through; unexpected Error → safe 500 with no internal leak; `X-Request-Id` echoed. |
| `security/secrets-no-leak.e2e-spec.ts` | no sentinel secret appears in body or headers, including when an Error/HttpException embeds one. |

**Wave-2 (gated, ready): `test/e2e/`** — tenant isolation + role enforcement
(RLS), public-link no-leak, Paymob webhook HMAC + idempotency. These require the
local Supabase stack and run under `E2E_STACK=1` (webhook also needs
`PAYMOB_ENABLED=true`). Per the concurrency rule, they stay skipped until
data-platform signals migrations are stable.

### How the test auth keeps RLS real without GoTrue
`SupabaseAuthGuard` verifies RS256 against `SUPABASE_JWKS_URL`. Tests point that
at a local JWKS server serving the public half of a process-local RSA keypair and
mint tokens with the private half. Verification is genuine; the minted `sub`
matches a seeded `auth.users.id`, so Postgres RLS answers as it would for that
real signed-in user. See `test/README.md`.

---

## 3. Security findings status (from AUDIT §2)

These are tracked here for QA sign-off; the fixes live in files owned by
data-platform / domain-api (requested via lead). The Wave-2 suites double as
acceptance tests.

| # | Sev | Finding | Fix owner | QA acceptance test |
|---|---|---|---|---|
| S1 | High | Paymob `plan`/`business_id` from HMAC-unprotected `extras` | domain-api (`billing.service.ts`) | `e2e/billing-webhook` (tampered-field reject; plan/amount from server). |
| S2 | Med | Webhook not idempotent on replay | domain-api | `e2e/billing-webhook` (replay must not extend period). |
| S3 | Med | `admin()` in public owner-preview path | domain-api (`public.controller.ts` → RPC) | `e2e/public-link` + admin()-audit review. |
| S4 | Med | CORS reflects any `*.vercel.app` | data-platform/domain (`bootstrap.ts`) | `security/cors` (policy fn documents current behaviour; tighten + retest). |
| S5 | Low | `@Roles()` exact-match; `ROLE_RANK` dead | domain-api (`business-scope.guard.ts`) | add guard unit test on chosen semantics. |
| Roles bug | High | `products.controller` delete `@Roles` contradiction lets `accountant` | domain-api | `e2e` role test on `DELETE /products/:id` (Wave-2). |
| — | — | invoice_status `void` vs invalid `cancelled` predicates | data-platform (SQL) | SQL/e2e enum-equality assertion. |

**Verified-good (do not re-flag):** JWKS RS256 guard, `forUser`/RLS tenant guard,
Paymob HMAC `timingSafeEqual` verify-before-use, cron secret timing-safe, no
SSRF, no PostgREST injection (`searchTerm()`), no secrets logged/returned,
exception filter strips internals. No committed secret in history.

---

## 4. Verification evidence (commands)

```bash
npx jest                                   # 88/88 existing specs green
npx jest --config test/jest-e2e.json       # 40 pass, 13 Wave-2 skipped
npm run typecheck                          # clean
npm run build                              # clean
# openapi (needs TS runner added — see §5): emits valid OpenAPI 3.0, 81 paths
```

---

## 5. ACTION — package.json scripts the lead must add

package.json is owned by data-platform. Add:

```jsonc
"test:e2e": "jest --config test/jest-e2e.json",
"openapi":  "ts-node --transpile-only scripts/generate-openapi.ts"
```

`openapi` needs a TypeScript runner in `devDependencies` (not currently present):
add **`ts-node`** (used above) or **`tsx`** (then `"openapi": "tsx scripts/generate-openapi.ts"`).
The generator itself is verified working (compiled with the project `typescript`
and run → valid `openapi.json`, 81 paths / 32 schemas).

---

## 6. Open items / next waves

- Wave-2: run the gated stack suites once migrations are signalled stable; wire
  the webhook period-end assertion after S2 lands; add `DELETE /products/:id`
  role test after the roles-bug fix.
- Fill per-endpoint request/response bodies in `API_CONTRACT.md`.
- Add a SQL/e2e assertion that the live `invoice_status` enum equals the TS
  `INVOICE_STATUSES` list.
- Consider CI wiring: `test:e2e` (Wave-1), `openapi` + diff against committed
  `openapi.json`.
