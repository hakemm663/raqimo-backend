# Security Policy

Raqimo handles businesses' financial data. Security is treated as a first-class
requirement, not an afterthought.

## Reporting a vulnerability

**Do not open a public GitHub issue for security problems.**

Report privately through GitHub private vulnerability reporting
(<https://github.com/hakemm663/raqimo-backend/security/advisories/new>) or email
**security@raqmio.com** with:

- a description of the issue and its impact,
- steps to reproduce (a proof-of-concept if possible),
- the affected endpoint(s), commit, or deployment URL.

We aim to acknowledge within **48 hours** and to provide a remediation timeline
within **7 days**. Please give us a reasonable window to fix the issue before any
public disclosure. We do not currently run a paid bug-bounty program, but we
credit reporters who responsibly disclose.

## Scope

In scope: this repository — the API at `api.raqmio.com` (`/api/v1/...`), its
webhooks (Meta `/webhooks/meta`, Paymob `/billing/webhook/paymob`), the cron
endpoints (`/jobs/...`), public links (`/public/...`), the Python AI agent in
`ai-agent/`, and the Supabase migrations / RLS policies in `supabase/`.
Especially interesting: anything that reads or changes another business's data,
a role doing more than it should, a webhook accepted without a valid signature,
an AI action executed without the person's confirmation, or a secret that leaks
in a response or log.

Out of scope here (report them the same way): the web dashboard (`raqimo-web`)
and the mobile apps (`raqimo-mobile`); third-party platforms themselves (Meta,
Paymob, Supabase, Vercel, Groq); denial of service by volume; social
engineering; automated scanner output without a demonstrated impact. Test only
against your own account and business; never access other people's data beyond
what is needed to show the issue.

## Supported versions

Only the currently deployed `main`/production build of `api.raqmio.com` is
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
- `supabase/test-signing-keys.json` is a deliberately committed **test-only** JWT
  signing key for the local Supabase stack and e2e tests; it has no link to
  production.

## Supply chain and CI

- CI (`.github/workflows/ci.yml`) scans the full git history with gitleaks on
  every push and PR, runs GitHub dependency review on PRs (blocks a new npm or
  pip dependency with a high/critical advisory) and `npm audit` of production
  dependencies.
- Every GitHub Action is pinned to a full commit SHA; Dependabot keeps actions,
  npm and pip packages current with a 3-day cooldown.
- New dependencies are pinned to an exact version at least 3 days old (`.npmrc`:
  `save-exact`, `min-release-age=3`; `ai-agent/requirements*.txt` use `==`).
  See [CONTRIBUTING.md](CONTRIBUTING.md).
