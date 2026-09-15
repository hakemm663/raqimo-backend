# Security Policy

Raqimo handles businesses' financial data. Security is treated as a first-class
requirement, not an afterthought.

## Reporting a vulnerability

**Do not open a public GitHub issue for security problems.**

Email **security@raqimo.com** with:

- a description of the issue and its impact,
- steps to reproduce (a proof-of-concept if possible),
- the affected endpoint(s), commit, or deployment URL.

We aim to acknowledge within **48 hours** and to provide a remediation timeline
within **7 days**. Please give us a reasonable window to fix the issue before any
public disclosure. We do not currently run a paid bug-bounty program, but we
credit reporters who responsibly disclose.

## Supported versions

Only the currently deployed `main`/production build of `api.raqimo.com` is
supported. Older commits and preview deployments receive no security support.

## Security model (how this backend protects data)

- **Backend is the only holder of secrets.** `SUPABASE_SERVICE_ROLE_KEY`,
  `GROQ_API_KEY`, `PAYMOB_SECRET_KEY`, `PAYMOB_HMAC_SECRET`, `ETA_CLIENT_SECRET`,
  and `FIREBASE_PRIVATE_KEY` live only in server environment variables. They are
  never returned in a response, logged, or shipped to the web or mobile clients.
- **Row Level Security (RLS) is the last line of defense.** Every user-facing
  request runs against Postgres with the caller's own Supabase JWT
  (`SupabaseService.forUser(token)`), so the database enforces tenant isolation
  even if application code has a bug.
- **Service-role access is fenced off.** The RLS-bypassing `admin()` client is
  used only where there is no user to act as: the HMAC-verified Paymob webhook
  and scheduled jobs. It is never reachable from a normal user route.
- **Authentication.** Supabase RS256 JWTs are verified locally against the
  project JWKS (`supabase-auth.guard.ts`); the audience must be `authenticated`.
- **Tenant scope.** Business-scoped routes require the `X-Business-Id` header and
  verify membership via the caller's JWT (`business-scope.guard.ts`).
- **Input validation.** A global `ValidationPipe` runs with `whitelist` and
  `forbidNonWhitelisted`, so unknown fields are stripped and rejected.
- **Transport & headers.** `helmet()` sets secure headers; CORS is restricted to
  the known Raqimo web origins (and the web project's Vercel previews). TLS is
  terminated by the host (Vercel / Railway).
- **Payments.** The Paymob callback verifies the HMAC signature before reading a
  single field, and is idempotent so a replayed callback cannot double-charge or
  double-extend a subscription.

## Secret handling for contributors

- Never commit `.env`, keys, or tokens. `.env` is gitignored; only `.env.example`
  (with blank values) is tracked.
- Rotate any credential that is ever exposed, pasted into a chat, or committed by
  mistake — treat it as compromised.
- Production secrets are configured only in the host's environment-variable store.
