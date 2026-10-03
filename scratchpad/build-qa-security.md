# BUILD — qa-security progress log

Branch: `feat/backend-production-ready` · Phase: BUILD (write, owned files only)

## Plan (ordered)
1. [ ] docs/METRICS.md — contract E single source of truth
2. [ ] e2e harness scaffold (test/**, jest-e2e.json, test-auth, seed) + unit tests of keypair/JWKS/JWT
3. [ ] scripts/generate-openapi.ts
4. [ ] security tests (throttler 429, CORS, secrets, exception envelope)
5. [ ] docs/API_CONTRACT.md skeleton
6. [ ] docs/QA_REPORT.md

## Key facts verified from source
- `src/config/env.ts` computes `env` (incl. derived `SUPABASE_JWKS_URL`) at IMPORT time from process.env. Tests MUST set env before env.ts import → use jest `setupFiles`.
- `SupabaseAuthGuard` builds `createRemoteJWKSet(SUPABASE_JWKS_URL)` in its constructor; verifies RS256, `audience:'authenticated'`, requires `sub`. (`src/common/guards/supabase-auth.guard.ts`)
- `applyAppConfig(app)` in `src/bootstrap.ts` applies helmet/CORS/prefix/validation/filter/swagger. `buildCorsOptions(env)` is exported & pure → unit-testable.
- `AllExceptionsFilter` envelope = `{statusCode, code, message, requestId, path, timestamp}`; ThrottlerException → code `too_many_requests`.
- `AppThrottlerGuard` keys on `u:<userId>` or `ip:<x-real-ip|req.ip>`.
- Default throttle: 60s/300. Public: view 30, pixel 60, pdf 10. AI ask/parse 15, audit/analyze 20/30. receipt scan 10. contact/deletion 5, deletion-confirm 10.
- No supertest dependency → use `app.listen(0)` + Node global `fetch`.
- package.json NOT ours → request scripts `test:e2e`, `openapi` from lead.

## Decisions
- jest-e2e config: rootDir project root, testMatch `**/*.e2e-spec.ts` under test/, own setup file, ts-jest root tsconfig.
- Wave-1 (run now, no DB): throttler/cors/filter/secrets + auth-guard-accepts-minted-token (guard needs no DB). Stack-backed suites gated behind `E2E_STACK=1` (describe.skip otherwise).
- Test RSA keypair generated once per process (sync) in test/auth/test-keys.ts; local JWKS http server on fixed port (TEST_JWKS_PORT, default 34527); SUPABASE_JWKS_URL set to it in setup.

## Status log — DONE
1. [x] docs/METRICS.md — committed 90fc797
2. [x] e2e harness + Wave-1 security tests — committed 1b62d66 (40 tests green)
3. [x] scripts/generate-openapi.ts — committed bf73375 (verified: 81 paths, valid OpenAPI 3.0)
4. [x] Wave-2 gated scaffolds + seed + runbook — committed 883405f (13 skipped)
5. [x] docs/API_CONTRACT.md + docs/QA_REPORT.md — committed 0443aea

Final verification: existing 88/88 green · e2e 40 pass / 13 Wave-2 skip · typecheck clean · build clean.

## Harness artifact note
Write-tool output appended a stray `</content>` line to every file; stripped each with perl. Watch for this.

## package.json lines for lead (data-platform owns package.json)
- "test:e2e": "jest --config test/jest-e2e.json"
- "openapi":  "ts-node --transpile-only scripts/generate-openapi.ts"  (needs ts-node OR tsx devDep)

## Concurrency note
Other agents committing to same branch in parallel (interleaved history). I only ever `git add`ed my owned paths; their uncommitted working-tree changes left untouched.

---

## Wave-2 session log

### Task 1: JWT fix (completed prior session)
- Generated static RSA-2048 keypair: `test/auth/test-keys.json` (private+public) + `supabase/test-signing-keys.json` (public only, for GoTrue)
- `test/auth/test-auth.ts` rewritten to load static keypair instead of random per-process
- GoTrue `signing_keys_path` approach failed (key format issues) → instead injected RSA public key directly into PostgREST container's `PGRST_JWT_SECRET` JWKS
- `test/setup-e2e.ts`: Wave-2 mode sets `SUPABASE_URL=http://127.0.0.1:54321` + real local anon/service_role keys
- `test/seed/seed-loader.ts`: added `findPsql()` for Homebrew psql path detection
- `test/security/secrets-no-leak.e2e-spec.ts`: sanity check fixed for Wave-2 (real JWT, not `SECRET_*`)
- Empirically verified: "owner A reads own business" → 200 (was 403)

### Task 2: Wave-2 suites green (completed prior session)
- tenant-isolation: 50 pass, 4 skip (billing-webhook without PAYMOB_ENABLED)
- E2E_STACK=1 PAYMOB_ENABLED=true: 54 pass, 0 skip

### Task 3: Regression tests (completed this session)
- Written: `test/e2e/regression.e2e-spec.ts`
- Defect #1: vercel.json no functions block + chromium-min dep (static, no stack needed)
- Defect #2: PDF %PDF bytes (stack; skip if no Chromium) + non-500 reachability (always)
- Defect #3: KPI contradiction case (invoiced=0, collected>0, collection_rate=null) + rate ≤ 100 + net_cash alias
- Defect #4: pixel.gif dedup + owner-preview-not-tracked + client enum labels
- Defect #5: unread COUNT + no-emoji + 8-type CHECK + invoice_created + overdue_digest
- Defect #6: income_payments() excludes void + home_kpis collected excludes void + repair count
- All queries use `psqlJson` / `psqlCount` (json_build_object wrapper) to avoid raw-scalar parse issues
- `npm run typecheck` → clean; `npm run build` → clean

### Task 4: Docs (completed this session)
- `docs/API_CONTRACT.md` §D: updated to 8 types with table; Changelog entry updated to name 8 types
- `docs/QA_REPORT.md`: updated to Wave-2 complete; added final counts (192 total), coverage matrix, regression catalogue, S1-S5 status table, verification commands

### Real product defects (do not edit src — reported to lead)
- S1: `src/modules/billing/billing.service.ts` — Paymob extras.plan used after HMAC verify
- S2: `src/modules/billing/billing.service.ts` — webhook replay extends period
- S3: `src/modules/public/public.controller.ts` → RPC uses admin() for owner-preview path
- S4: `src/bootstrap.ts` `buildCorsOptions()` — *.vercel.app CORS wildcard
- S5: `src/common/guards/business-scope.guard.ts` — @Roles exact-match, ROLE_RANK dead
- Roles bug: `src/modules/products/products.controller.ts` — @Roles('owner') missing on DELETE
