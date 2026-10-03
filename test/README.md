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

## Wave-2 run

```bash
supabase start                 # local stack (uses signing_keys_path in config.toml)
supabase db reset              # applies migrations + seeds the test schema

# Stack suites — run each in its OWN process (deterministic; no manual step).
# Running them all in one jest process is flaky: the in-process JWKS server binds
# a fixed port and the suites share the DB. Separate processes = all green (35/35).
for s in tenant-isolation public-link billing-webhook regression; do
  E2E_STACK=1 PAYMOB_ENABLED=true npx jest --config test/jest-e2e.json "test/e2e/$s.e2e-spec.ts"
done
```

`loadSeed()` clears all data for the two test businesses then applies `seed.sql`,
so every suite's `beforeAll` starts from a known state regardless of order.

`supabase/config.toml` has `signing_keys_path = "./test-signing-keys.json"` under
`[auth]`. This causes GoTrue to sign tokens with the committed static RS256 key AND
causes the supabase CLI to configure PostgREST's `PGRST_JWT_SECRET` with the
corresponding JWKS automatically. **No manual `docker exec` / container restart is
needed.** The same public key is served by the in-process JWKS server
(`test/auth/test-auth.ts`) so both the Nest auth guard AND local PostgREST accept
test-minted tokens.

Override points: `TEST_DATABASE_URL` (default `postgresql://postgres:postgres@127.0.0.1:54322/postgres`),
`TEST_JWKS_PORT` (default `34527`).

The seed and webhook assertions encode the **fixed** contracts (cash-basis
metrics, S1 plan/amount-from-server, S2 idempotency). Some Wave-2 assertions are
expected to fail until the corresponding domain-api/data-platform fixes land —
that is intentional: they are the acceptance tests for those fixes.
