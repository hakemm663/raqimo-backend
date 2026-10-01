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
 */
import { TEST_JWKS_URL, TEST_SUPABASE_URL } from './auth/test-config';

process.env.NODE_ENV = 'test';

// ── Supabase core (env.ts requires these) ───────────────────────────────────
process.env.SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_ANON_KEY = 'test-anon-key-'.padEnd(40, 'x');
// Service role must look real (len >= 20) AND be a recognizable needle.
process.env.SUPABASE_SERVICE_ROLE_KEY = 'SECRET_SERVICE_ROLE_' + 'z'.repeat(40);

// Point the auth guard's JWKS fetch at our local test JWKS server.
process.env.SUPABASE_JWKS_URL = TEST_JWKS_URL;

// ── CORS allowlist for the CORS tests (known, explicit origins) ─────────────
process.env.CORS_ORIGINS = 'https://app.raqmio.com,https://raqmio.com';

// ── Sentinel secrets (needles for the secret-leak test) ─────────────────────
process.env.GROQ_API_KEY = 'SECRET_GROQ_' + 'a'.repeat(40);
process.env.PAYMOB_SECRET_KEY = 'SECRET_PAYMOB_' + 'b'.repeat(40);
process.env.PAYMOB_HMAC_SECRET = 'SECRET_HMAC_' + 'c'.repeat(40);
process.env.FIREBASE_PRIVATE_KEY = 'SECRET_FIREBASE_' + 'd'.repeat(40);
process.env.CRON_SECRET = 'SECRET_CRON_' + 'e'.repeat(40);
process.env.MAILJET_SECRET_KEY = 'SECRET_MAILJET_' + 'f'.repeat(40);

// ── Mail (defaults exist, set anyway for determinism) ───────────────────────
process.env.MAIL_FROM_EMAIL = 'no-reply@raqmio.com';
process.env.SUPPORT_INBOX_EMAIL = 'raqimosupport@gmail.com';

// Keep optional integrations OFF so assertFeature() doesn't demand their creds.
process.env.PAYMOB_ENABLED = 'false';
process.env.ETA_ENABLED = 'false';
