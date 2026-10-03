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

/**
 * Reset the test data to the known seed state: clear ALL rows for the two test
 * businesses first, then apply seed.sql. Clearing first makes every suite's
 * `beforeAll(loadSeed)` pristine regardless of what a previous suite created or
 * left behind — the fix for cross-suite e2e pollution. Throws if psql is missing
 * or the SQL errors.
 */
export function loadSeed(databaseUrl: string = TEST_DATABASE_URL): void {
  clearSeed(databaseUrl);
  execFileSync(PSQL, [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-f', SEED_SQL], {
    stdio: 'pipe',
  });
}

/**
 * Remove ALL data for the two test businesses (not just the literal seed rows).
 * Tests create extra invoices/payments/events/notifications that reference the
 * seed customer/business, so a narrow "delete the seed ids" teardown would hit a
 * foreign-key violation and leave the DB in a broken state for the next suite
 * (the root cause of cross-suite e2e pollution). Delete children before parents.
 */
export function clearSeed(databaseUrl: string = TEST_DATABASE_URL): void {
  const BIZ = `('b1000000-0000-4000-8000-000000000001','b2000000-0000-4000-8000-000000000002')`;
  const USERS = `('0a000000-0000-4000-8000-000000000001','0b000000-0000-4000-8000-000000000002')`;
  const sql = `
    -- invoice-scoped children (invoice_items has no business_id)
    delete from public.invoice_items where invoice_id in
      (select id from public.invoices where business_id in ${BIZ});
    -- business-scoped children (delete before invoices/customers/businesses)
    delete from public.payments             where business_id in ${BIZ};
    delete from public.invoice_events       where business_id in ${BIZ};
    delete from public.invoice_installments where business_id in ${BIZ};
    delete from public.notifications        where business_id in ${BIZ};
    delete from public.expenses             where business_id in ${BIZ};
    delete from public.ai_tool_calls        where business_id in ${BIZ};
    delete from public.ai_messages          where business_id in ${BIZ};
    delete from public.ai_conversations     where business_id in ${BIZ};
    delete from public.chat_messages        where business_id in ${BIZ};
    delete from public.audit_log            where business_id in ${BIZ};
    delete from public.subscriptions        where business_id in ${BIZ};
    delete from public.payment_transactions where business_id in ${BIZ};
    delete from public.fiscal_settings      where business_id in ${BIZ};
    delete from public.invoice_counters     where business_id in ${BIZ};
    -- parents
    delete from public.invoices        where business_id in ${BIZ};
    delete from public.products        where business_id in ${BIZ};
    delete from public.customers       where business_id in ${BIZ};
    delete from public.business_members where business_id in ${BIZ};
    delete from public.businesses      where id in ${BIZ};
    delete from auth.users             where id in ${USERS};
  `;
  execFileSync(PSQL, [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-c', sql], { stdio: 'pipe' });
}
