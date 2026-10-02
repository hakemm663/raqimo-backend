# Raqimo backend — e2e / integration tests

Two waves. **Wave-1 runs now** (no live stack). **Wave-2** runs against a local
Supabase stack and is **gated off** until data-platform signals migrations are
stable (it solely owns `supabase start` / `db reset` this wave).

```
npx jest --config test/jest-e2e.json          # Wave-1 only (Wave-2 auto-skipped)
```

Recommended package.json scripts (data-platform owns package.json — please add):

```jsonc
"test:e2e": "jest --config test/jest-e2e.json",
"openapi":  "ts-node --transpile-only scripts/generate-openapi.ts"
// needs a TS runner devDep: `ts-node` (or `tsx`, then "tsx scripts/generate-openapi.ts")
```

## Layout

| Path | Purpose |
|---|---|
| `jest-e2e.json` | e2e jest config (rootDir = repo root, matches `test/**/*.e2e-spec.ts`). |
| `setup-e2e.ts` | Seeds env (incl. the local JWKS URL + sentinel secrets) **before** `src/config/env.ts` freezes it. |
| `auth/` | **TEST AUTH module**: test RSA keypair, local JWKS HTTP server, RS256 token minting. |
| `support/test-http.ts` | Boots a Nest app on an ephemeral port, driven by global `fetch` (no supertest dep). |
| `support/stack.ts` | `describeStack` — skips Wave-2 suites unless `E2E_STACK=1`. |
| `bootstrap/test-app.ts` | Boots the **real** AppModule via `applyAppConfig` (Wave-2). |
| `seed/` | `seed.sql` (2 users / 2 businesses / cross-role) + `seed-loader.ts` (psql) + `identities.ts`. |
| `security/*.e2e-spec.ts` | **Wave-1** — auth guard, throttler, CORS, exception envelope, secret-leak. |
| `auth/test-auth.e2e-spec.ts` | **Wave-1** — proves the keypair/JWKS/JWT chain in isolation. |
| `e2e/*.e2e-spec.ts` | **Wave-2** — tenant isolation, public link, Paymob webhook. |

## How the test auth works (no GoTrue)

`SupabaseAuthGuard` verifies RS256 against `SUPABASE_JWKS_URL`. In tests that URL
points at a local JWKS server (`test/auth/test-auth.ts`) serving the public half
of a process-local RSA keypair; tokens are minted with the private half. This
keeps signature verification **real** while removing the Supabase/GoTrue network
dependency. The minted `sub` matches a seeded `auth.users.id`, so Postgres RLS
answers exactly as it would for that signed-in user.

## Wave-2 run (once migrations are stable — data-platform signals go)

```bash
supabase start                 # local stack
supabase db reset              # applies migrations to the local DB

# ── REQUIRED one-time step (reproducibility caveat — see QA_REPORT §7) ──
# For forUser(jwt) DB calls to succeed, local PostgREST must TRUST the static
# test signing key (test/auth/test-keys.json, public half in
# supabase/test-signing-keys.json). Until config.toml's signing_keys_path is
# wired (currently commented), the running `supabase_rest_<id>` container's
# PGRST_JWT_SECRET must be set to a JWKS that INCLUDES that RSA public key
# (alongside the stack's own keys) and the container restarted. Without this,
# every authed request returns 403 and the isolation tests pass for the WRONG
# reason. This is why CI runs only the non-stack e2e (see .github/workflows/ci.yml).

# tenant-isolation + public-link:
E2E_STACK=1 npx jest --config test/jest-e2e.json test/e2e/tenant-isolation.e2e-spec.ts test/e2e/public-link.e2e-spec.ts

# webhook (also needs Paymob wired at boot; env is frozen at import):
E2E_STACK=1 PAYMOB_ENABLED=true npx jest --config test/jest-e2e.json test/e2e/billing-webhook.e2e-spec.ts
```

Override points: `TEST_DATABASE_URL` (default `postgresql://postgres:postgres@127.0.0.1:54322/postgres`),
`TEST_JWKS_PORT` (default `34527`).

The seed and webhook assertions encode the **fixed** contracts (cash-basis
metrics, S1 plan/amount-from-server, S2 idempotency). Some Wave-2 assertions are
expected to fail until the corresponding domain-api/data-platform fixes land —
that is intentional: they are the acceptance tests for those fixes.
