---
paths:
  - "supabase/**"
  - "src/common/db/**"
  - "DEPLOYMENT.md"
---

Database: Supabase Postgres 17. Migrations in `supabase/migrations/`, schema tests in `supabase/tests/`, error mapping in `src/common/db/db-error.ts`.

- Naming: `YYYYMMDDHHMMSS_snake_name.sql`, one concern per file. `_history_*` files and `_baseline_live_schema.sql` describe the original schema the reconcile migration replaced on the live project; they are history, not applied (`supabase/tests/run.sh` explains the replay order: shims `00*`, then every migration from `20260909000100_reconcile_live_schema.sql`).
- The database enforces the business rules (CLAUDE.md, migration `20261001000100_production_hardening.sql`): derived invoice columns, invoice lifecycle, payment rules, same-business references, free-plan limit, role-scoped access (`20261213000200_role_scoped_access.sql`), one business type per account (`20270101001300_type_lock_receipt_footer.sql`). The anon key is public, so a rule only in TypeScript is bypassable via PostgREST. Raise violations with `errcode 'P0001'` + a `hint` slug and map the slug in `db-error.ts`.
- Every new table: `business_id`, RLS enabled, policies for each role that needs it, explicit grants (none to `anon` unless public by design), and a test in `supabase/tests/NN_*.sql`. Secret-bearing tables (`*_secrets`) get no client grants at all. Service-role-only RPCs are revoked from `anon`/`authenticated`.
- Write migrations idempotent and additive where possible (`create … if not exists`, `create or replace` with a compatible signature, guarded `alter`). Destructive changes need a backup note and rollback SQL in the PR.
- Production: never `supabase db push` (the remote migration history drifted; `supabase/repair_migration_history.sql`, `DEPLOYMENT.md`). The OWNER applies one reviewed migration at a time with `supabase db query --linked --project-ref <ref> --file <file>`. Agents never apply migrations to production.
- `supabase/test-signing-keys.json` is a committed test-only JWT key for the local stack (`supabase/config.toml`), not a production secret.
- Test: `PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=… ./supabase/tests/run.sh` against a throwaway local Postgres 17 (CI job `database`); for RLS end to end, `npm run test:e2e` and the stack suites (`E2E_STACK=1`, `supabase start` + `supabase db reset --local`).
