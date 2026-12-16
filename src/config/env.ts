import { z } from 'zod';

/**
 * Every secret the API needs, validated once at boot.
 *
 * Supabase keys: accepts both the new short names and the legacy long names.
 * Whichever pair is present wins; if neither pair is complete the process
 * refuses to start and names the missing variable.
 *
 * Optional integrations (Paymob, ETA, Groq) are validated only when their
 * feature flag is on — see assertFeature() below.
 */

// Parse a boolean from an env string. z.coerce.boolean() is unsafe here —
// Boolean("false") is true, so PAYMOB_ENABLED=false would ENABLE Paymob.
const boolEnv = (def: boolean) =>
  z.preprocess((v) => {
    if (v === undefined || v === '') return def;
    if (typeof v === 'boolean') return v;
    return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
  }, z.boolean());

// A URL env var that tolerates a scheme-less value (e.g. "app.raqmio.com" pasted
// into a dashboard) by prepending https://. Falls back to `def` when unset.
const urlEnv = (def: string) =>
  z.preprocess(
    (v) => {
      if (v === undefined || v === '') return undefined; // let .default apply
      const s = String(v).trim();
      return /^https?:\/\//i.test(s) ? s : `https://${s}`;
    },
    z.string().url().default(def),
  );

// Optional URL: empty/unset → undefined (an empty dashboard field must not crash boot).
const optionalUrl = () =>
  z.preprocess((v) => (v === undefined || String(v).trim() === '' ? undefined : String(v).trim()), z.string().url().optional());

// Where Paymob sends the buyer back: a full http(s) URL, or a path such as
// "/app/settings-plan?billing=done" (resolved against APP_URL when used).
// Anything else (e.g. a pasted "<app>/..." placeholder) is ignored with a
// warning — a bad optional setting must never stop the API from booting.
export const returnUrlEnv = (name: string) =>
  z.preprocess((v) => {
    if (v === undefined) return undefined;
    const s = String(v).trim();
    if (!s) return undefined;
    if (s.startsWith('/') && !s.startsWith('//')) return s;
    try {
      const u = new URL(s);
      if (u.protocol === 'https:' || u.protocol === 'http:') return s;
    } catch {
      /* not a URL */
    }
    console.warn(`[env] ${name} is not a full URL or a /path — ignoring it.`);
    return undefined;
  }, z.string().optional());

// ── Raw process.env shape (no coercion yet) ──────────────────────────────────
const raw = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    API_PREFIX: z.string().default('api/v1'),
    CORS_ORIGINS: z.string().default('*'),

    // Supabase base URL — always required
    SUPABASE_URL: z.string().url({ message: 'SUPABASE_URL must be the https URL of your project' }),

    // ── Anon / publishable key: new name preferred, legacy accepted ──────────
    SUPABASE_ANON_KEY: z.string().optional(),
    SUPABASE_PUBLISHABLE_KEY: z.string().optional(),

    // ── Service-role key: new name preferred, legacy accepted ────────────────
    SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
    SUPABASE_SECRET_KEY: z.string().optional(),

    // Derived automatically from SUPABASE_URL if not provided
    SUPABASE_JWKS_URL: z.string().url().optional(),

    // ── Firebase Cloud Messaging (optional) ──────────────────────────────────
    FIREBASE_PROJECT_ID:   z.string().optional(),
    FIREBASE_CLIENT_EMAIL: z.string().optional(),
    FIREBASE_PRIVATE_KEY:  z.string().optional(),

    // ── Paymob ───────────────────────────────────────────────────────────────
    PAYMOB_ENABLED: boolEnv(false),
    PAYMOB_BASE_URL: z.string().url().default('https://accept.paymob.com'),
    PAYMOB_SECRET_KEY: z.string().optional(),
    PAYMOB_PUBLIC_KEY: z.string().optional(),
    PAYMOB_HMAC_SECRET: z.string().optional(),
    PAYMOB_CARD_INTEGRATION_ID: z.string().optional(),
    PAYMOB_INTENTION_PATH: z.string().default('/v1/intention/'),
    PAYMOB_CHECKOUT_PATH: z.string().default('/unifiedcheckout/'),
    /** Where Paymob sends the buyer after paying (e.g. https://app.raqmio.com/app?billing=done). */
    PAYMOB_REDIRECT_URL: returnUrlEnv('PAYMOB_REDIRECT_URL'),
    /** Transaction-processed callback; defaults to the one set on the integration in the Paymob dashboard. */
    PAYMOB_NOTIFICATION_URL: optionalUrl(),

    // ── ETA e-invoicing ───────────────────────────────────────────────────────
    ETA_ENABLED: boolEnv(false),
    ETA_ENVIRONMENT: z.enum(['preprod', 'production']).default('preprod'),
    ETA_CLIENT_ID: z.string().optional(),
    ETA_CLIENT_SECRET: z.string().optional(),

    APP_PUBLIC_URL: urlEnv('http://localhost:3000'),

    // ── Invoice PDF rendering (serverless Chromium) ──────────────────────────
    // On Vercel the PDF renderer uses `@sparticuz/chromium-min` + `puppeteer-core`.
    // chromium-min ships WITHOUT the ~50 MB browser binary, so the binary is
    // fetched once (then cached in /tmp) from a version-pinned remote "pack".
    // The pack version MUST match the installed @sparticuz/chromium-min major
    // (currently ^153) — see package.json. NOTE: from v153 the release asset is
    // named `-pack.x64.tar` (architecture-suffixed); the old `-pack.tar` name
    // 404s, which caused the production "PDF generation unavailable" 503. Verify
    // a new URL with a real download before changing it. Override without a code
    // deploy by setting CHROMIUM_PACK_URL in the environment (use the SAME
    // `.x64.tar` asset). Locally, leave it unset and point
    // PUPPETEER_EXECUTABLE_PATH at a local Chrome instead.
    CHROMIUM_PACK_URL: urlEnv(
      'https://github.com/Sparticuz/chromium/releases/download/v153.0.0/chromium-v153.0.0-pack.x64.tar',
    ),

    // ── Transactional email (Mailjet) ────────────────────────────────────────
    // Used for backend-sent mail that is NOT an auth email: the contact form
    // (support inbox + auto-reply), account-deletion OTP + confirmation, and
    // privacy-request acknowledgements. Auth emails (sign-up, password reset OTP)
    // are sent by Supabase Auth directly — see docs/AUTH_SETUP.md — never here.
    // When the keys are absent the email service self-disables (logs a warning,
    // never throws) so the server still boots and the rest of the API works.
    MAILJET_API_KEY: z.string().optional(),
    MAILJET_SECRET_KEY: z.string().optional(),
    // Verified sender in Mailjet. Matches the sender used for the Supabase Auth
    // emails so all Raqimo mail comes from one address.
    MAIL_FROM_EMAIL: z.string().email().default('no-reply@raqmio.com'),
    MAIL_FROM_NAME: z.string().default('Raqimo'),
    // The web app, for links in emails (welcome, trial reminders, plans).
    APP_URL: z.string().url().default('https://app.raqmio.com'),
    // Where contact-form and privacy/deletion requests are delivered for a human
    // to action.
    SUPPORT_INBOX_EMAIL: z.string().email().default('raqimosupport@gmail.com'),

    // ── Error reporting (optional) ───────────────────────────────────────────
    // A generic webhook that receives a small JSON payload when a server error is
    // reported (unhandled scheduled-job failure today; the AllExceptionsFilter can
    // reuse the same reporter for request 500s). Provider-agnostic on purpose —
    // any Slack Incoming Webhook / Sentry tunnel / custom collector URL works, so
    // no SDK is pulled in. Unset → the reporter logs only (never throws, never
    // blocks). Secrets are never included in the payload.
    ERROR_REPORTING_WEBHOOK_URL: optionalUrl(),

    // ── Scheduled jobs ────────────────────────────────────────────────────────
    // Shared secret an external scheduler (Supabase cron / GitHub Actions /
    // Railway cron) sends as `X-Cron-Secret` to run /jobs/*. When unset, the
    // job endpoints refuse to run.
    CRON_SECRET: z.string().optional(),

    // ── Meta: WhatsApp Cloud API, Messenger, Instagram, Lead Ads, Pages (optional) ──
    // developers.facebook.com → your app. Webhook URL = API_PUBLIC_URL/api/v1/webhooks/meta,
    // OAuth redirect = API_PUBLIC_URL/api/v1/social/meta/callback. See docs/META_SETUP.md.
    META_APP_ID: z.string().optional(),
    META_APP_SECRET: z.string().optional(),
    META_VERIFY_TOKEN: z.string().optional(),
    META_CONFIG_ID: z.string().optional(),
    META_WA_CONFIG_ID: z.string().optional(),
    META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v26.0'),
    API_PUBLIC_URL: optionalUrl(),
    // 32-byte key that encrypts Meta tokens at rest (openssl rand -hex 32). Never rotate without re-connecting.
    SOCIAL_TOKEN_KEY: z.string().optional(),
    // ── Raqimo AI agent (Python FastAPI service in ai-agent/) ──
    AI_AGENT_URL: optionalUrl(),
    AI_AGENT_KEY: z.string().optional(),
    AI_USD_PER_M_INPUT: z.coerce.number().nonnegative().default(0.59),
    AI_USD_PER_M_OUTPUT: z.coerce.number().nonnegative().default(0.79),
  })
  // Vercel (and some CI/shells) inject configured-but-blank variables as empty
  // strings rather than leaving them unset. Zod's .default()/.optional() only
  // trigger on `undefined`, so an empty ETA_ENVIRONMENT="" would fail the enum
  // and crash boot. Strip empty strings first so blank vars are treated as
  // absent and their defaults apply.
  .parse(
    Object.fromEntries(
      Object.entries(process.env).filter(([, v]) => v !== undefined && v !== ''),
    ),
  );

// ── Resolve aliased Supabase keys ─────────────────────────────────────────────
function resolveKey(
  primary: string | undefined,
  alias: string | undefined,
  primaryName: string,
  aliasName: string,
  optional = false,
): { value: string; scheme: 'new' | 'legacy' } {
  if (primary && primary.length >= 20) return { value: primary, scheme: 'new' };
  if (alias && alias.length >= 20) return { value: alias, scheme: 'legacy' };
  if (optional) return { value: '', scheme: 'new' };
  throw new Error(
    `Missing Supabase key. Set ${primaryName} (preferred) or ${aliasName} (legacy) in your environment.`,
  );
}

// Anon/publishable key is required — every user-facing query runs through it.
const anonResolved = resolveKey(
  raw.SUPABASE_ANON_KEY,
  raw.SUPABASE_PUBLISHABLE_KEY,
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
);

// Service-role key is OPTIONAL at boot: it bypasses RLS and is only used by the
// Paymob webhook and scheduled jobs. SupabaseService.admin() throws a clear
// error if it's called without this set, so local dev and all user-facing
// endpoints run fine without the secret.
const serviceResolved = resolveKey(
  raw.SUPABASE_SERVICE_ROLE_KEY,
  raw.SUPABASE_SECRET_KEY,
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SECRET_KEY',
  true,
);

// ── Normalised config object ──────────────────────────────────────────────────
export const env = {
  ...raw,
  SUPABASE_ANON_KEY: anonResolved.value,
  SUPABASE_SERVICE_ROLE_KEY: serviceResolved.value,
  SUPABASE_JWKS_URL:
    raw.SUPABASE_JWKS_URL ??
    `${raw.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/.well-known/jwks.json`,
} as const;

export type Env = typeof env;

// ── Singleton loader ──────────────────────────────────────────────────────────
let _loaded = false;

export function loadEnv(): Env {
  if (!_loaded) {
    _loaded = true;
    const anonScheme = anonResolved.scheme === 'legacy' ? 'SUPABASE_PUBLISHABLE_KEY (legacy)' : 'SUPABASE_ANON_KEY';
    const svcScheme =
      serviceResolved.scheme === 'legacy' ? 'SUPABASE_SECRET_KEY (legacy)' : 'SUPABASE_SERVICE_ROLE_KEY';
    // eslint-disable-next-line no-console
    console.log(`[env] Supabase anon key  → ${anonScheme}`);
    // eslint-disable-next-line no-console
    console.log(`[env] Supabase service   → ${svcScheme}`);
    // eslint-disable-next-line no-console
    console.log(`[env] JWKS URL           → ${env.SUPABASE_JWKS_URL}`);
  }
  return env;
}

/**
 * Guards an optional integration. Call at boot so that enabling a feature
 * without its credentials is a startup failure, not a runtime surprise.
 */
export function assertFeature(e: Env, feature: 'paymob' | 'eta' | 'ai'): void {
  const missing: string[] = [];
  if (feature === 'paymob' && e.PAYMOB_ENABLED) {
    if (!e.PAYMOB_SECRET_KEY) missing.push('PAYMOB_SECRET_KEY');
    if (!e.PAYMOB_PUBLIC_KEY) missing.push('PAYMOB_PUBLIC_KEY');
    if (!e.PAYMOB_HMAC_SECRET) missing.push('PAYMOB_HMAC_SECRET');
    if (!e.PAYMOB_CARD_INTEGRATION_ID) missing.push('PAYMOB_CARD_INTEGRATION_ID');
  }
  if (feature === 'eta' && e.ETA_ENABLED) {
    if (!e.ETA_CLIENT_ID) missing.push('ETA_CLIENT_ID');
    if (!e.ETA_CLIENT_SECRET) missing.push('ETA_CLIENT_SECRET');
  }
  if (missing.length) {
    throw new Error(`${feature.toUpperCase()} is enabled but these are missing: ${missing.join(', ')}`);
  }
}
