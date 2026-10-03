/**
 * Shared constants for the test-auth harness.
 *
 * IMPORTANT: this file must NOT import anything from `src/` — it is loaded by
 * `test/setup-e2e.ts` which runs BEFORE `src/config/env.ts` is first imported,
 * and env.ts freezes its config (including the derived JWKS URL) at import time.
 */

/** Fixed loopback port the test JWKS server binds. Override with TEST_JWKS_PORT. */
export const TEST_JWKS_PORT = Number(process.env.TEST_JWKS_PORT || 34527);

/** Path the JWKS JSON is served at (mirrors Supabase's well-known path). */
export const TEST_JWKS_PATH = '/auth/v1/.well-known/jwks.json';

/** Full JWKS URL the SupabaseAuthGuard will fetch from. */
export const TEST_JWKS_URL = `http://127.0.0.1:${TEST_JWKS_PORT}${TEST_JWKS_PATH}`;

/** Issuer we stamp on minted tokens (not verified by the guard, but realistic). */
export const TEST_ISSUER = 'https://test.supabase.co/auth/v1';

/** The audience Supabase uses for real signed-in users; the guard requires it. */
export const TEST_AUDIENCE = 'authenticated';

/** Supabase project URL used across the test env. */
export const TEST_SUPABASE_URL = 'https://test.supabase.co';
