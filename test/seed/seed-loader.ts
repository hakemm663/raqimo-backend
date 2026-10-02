/**
 * Loads test/seed/seed.sql into the LOCAL Supabase Postgres for Wave-2 e2e.
 *
 * Dependency-free: shells out to `psql` (shipped with the Supabase CLI / local
 * stack) rather than adding a `pg` dependency. The connection string defaults to
 * the Supabase local default and can be overridden with TEST_DATABASE_URL.
 *
 * Wave-2 flow (owned by data-platform to START the stack):
 *   supabase start            # data-platform
 *   supabase db reset         # applies migrations
 *   E2E_STACK=1 jest --config test/jest-e2e.json
 *     → each stack suite calls loadSeed() in beforeAll.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

/**
 * Locate psql: check the Homebrew libpq path (macOS local dev) first, then fall
 * back to PATH. The task runbook documents the correct install location.
 */
const PSQL_CANDIDATES = [
  '/opt/homebrew/opt/libpq/bin/psql',
  '/usr/local/opt/libpq/bin/psql',
  'psql', // assume in PATH in CI
];
function findPsql(): string {
  for (const p of PSQL_CANDIDATES) {
    if (p === 'psql' || existsSync(p)) return p;
  }
  return 'psql';
}
const PSQL = findPsql();

/** Supabase local Postgres default; override with TEST_DATABASE_URL. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const SEED_SQL = resolve(__dirname, 'seed.sql');

/** Run seed.sql (idempotent). Throws if psql is missing or the SQL errors. */
export function loadSeed(databaseUrl: string = TEST_DATABASE_URL): void {
  execFileSync(PSQL, [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-f', SEED_SQL], {
    stdio: 'pipe',
  });
}

/** Remove the seeded rows (reverse FK order). Best-effort cleanup for teardown. */
export function clearSeed(databaseUrl: string = TEST_DATABASE_URL): void {
  const sql = `
    delete from public.invoices where id = 'a1000000-0000-4000-8000-000000000001';
    delete from public.customers where id = 'c1000000-0000-4000-8000-000000000001';
    delete from public.business_members where business_id in
      ('b1000000-0000-4000-8000-000000000001','b2000000-0000-4000-8000-000000000002');
    delete from public.businesses where id in
      ('b1000000-0000-4000-8000-000000000001','b2000000-0000-4000-8000-000000000002');
    delete from auth.users where id in
      ('0a000000-0000-4000-8000-000000000001','0b000000-0000-4000-8000-000000000002');
  `;
  execFileSync(PSQL, [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-c', sql], { stdio: 'pipe' });
}
