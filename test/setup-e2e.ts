/**
 * e2e / integration env bootstrap.
 *
 * Runs via jest `setupFiles` — i.e. BEFORE any test file (and therefore before
 * `src/config/env.ts`) is imported. `env.ts` validates and FREEZES process.env
 * at import time (it even derives SUPABASE_JWKS_URL once), so every value the
 * harness relies on must be in place here.
 *
 * None of these are real credentials. The Supabase/Groq/Paymob/Mailjet clients
 * are never actually reached by the Wave-1 tests (they mock Supabase or hit
 * routes that need no external call). The sentinel SECRET_* values exist so the
 * "secrets never leak in a response" test has a known needle to search for.
 *
 * Wave-2 (E2E_STACK=1): points SUPABASE_URL at the local Supabase stack so that
 * SupabaseService.forUser(jwt) DB calls reach local PostgREST with real RLS.
 * The local ANON_KEY / SERVICE_ROLE_KEY are the standard defaults for the local
 * CLI stack (jwt_secret = super-secret-jwt-token-with-at-least-32-characters-long).
 * SUPABASE_JWKS_URL still points at our test JWKS server (port 34527) which
 * serves the static RSA-256 public key from test/auth/test-keys.json. That same
 * public key was added to PostgREST's PGRST_JWT_SECRET JWKS so both the Nest
 * guard AND local PostgREST accept the minted test tokens.
 */
import { TEST_JWKS_URL, TEST_SUPABASE_URL } from './auth/test-config';

process.env.NODE_ENV = 'test';

const STACK = process.env.E2E_STACK === '1' || process.env.E2E_STACK === 'true';

// ── Supabase core (env.ts requires these) ───────────────────────────────────
if (STACK) {
  // Wave-2: use the real local Supabase stack so forUser(jwt) reaches PostgREST.
  process.env.SUPABASE_URL = 'http://127.0.0.1:54321';
  // Standard defaults for the local CLI stack (jwt_secret = well-known default).
  // These are NOT production secrets — they only work against the local dev stack.
  process.env.SUPABASE_ANON_KEY =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
    'eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.' +
    'CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
  process.env.SUPABASE_SERVICE_ROLE_KEY =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
    'eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.' +
    'EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
} else {
  // Wave-1: fake URL; DB is never actually reached.
  process.env.SUPABASE_URL = TEST_SUPABASE_URL;
  process.env.SUPABASE_ANON_KEY = 'test-anon-key-'.padEnd(40, 'x');
  // Service role must look real (len >= 20) AND be a recognizable needle.
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'SECRET_SERVICE_ROLE_' + 'z'.repeat(40);
}

// Always point the auth guard's JWKS fetch at our static-key local JWKS server.
// That server serves the public half of test/auth/test-keys.json (RSA-256).
// Local PostgREST is also configured to trust this same RSA public key.
process.env.SUPABASE_JWKS_URL = TEST_JWKS_URL;

// ── CORS allowlist for the CORS tests (known, explicit origins) ─────────────
process.env.CORS_ORIGINS = 'https://app.raqmio.com,https://raqmio.com';

// ── Sentinel secrets (needles for the secret-leak test) ─────────────────────
// These must still be set even in Wave-2 for the existing security test suites.
process.env.GROQ_API_KEY = 'SECRET_GROQ_' + 'a'.repeat(40);
process.env.PAYMOB_SECRET_KEY = 'SECRET_PAYMOB_' + 'b'.repeat(40);
process.env.PAYMOB_HMAC_SECRET = 'SECRET_HMAC_' + 'c'.repeat(40);
process.env.FIREBASE_PRIVATE_KEY = 'SECRET_FIREBASE_' + 'd'.repeat(40);
process.env.CRON_SECRET = 'SECRET_CRON_' + 'e'.repeat(40);
process.env.MAILJET_SECRET_KEY = 'SECRET_MAILJET_' + 'f'.repeat(40);
// Present so a Wave-2 paymob-enabled run passes assertFeature() at boot.
process.env.PAYMOB_PUBLIC_KEY = 'SECRET_PAYMOB_PUB_' + 'g'.repeat(40);
process.env.PAYMOB_CARD_INTEGRATION_ID = '123456';

// ── Mail (defaults exist, set anyway for determinism) ───────────────────────
process.env.MAIL_FROM_EMAIL = 'no-reply@raqmio.com';
process.env.SUPPORT_INBOX_EMAIL = 'raqimosupport@gmail.com';

// Optional integrations default OFF (Wave-1). A Wave-2 run can enable Paymob by
// pre-setting PAYMOB_ENABLED=true (set-if-unset so it is not clobbered here).
if (!process.env.PAYMOB_ENABLED) process.env.PAYMOB_ENABLED = 'false';
if (!process.env.ETA_ENABLED) process.env.ETA_ENABLED = 'false';
