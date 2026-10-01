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
