# Contributing to raqimo-backend

The Raqimo API (NestJS + Supabase/Postgres) and the Python AI agent
(`ai-agent/`, FastAPI + Groq). This backend is the single source of truth and the
only holder of secrets for the web and mobile clients. Read
[CLAUDE.md](CLAUDE.md) for the rules (RLS via `forUser(jwt)`, the `admin()`
allowlist, `dbError()`, business dates) and [.claude/rules/](.claude/rules/) for
one note per feature area (Claude Code loads a note when an agent touches its
files; they are the best map for people too).

- **Bugs and ideas:** open an issue with a template. The repo is public: no
  customer data, JWTs, webhook payloads with personal data or `.env` values.
- **Security problems:** never a public issue. See [SECURITY.md](SECURITY.md).

## Set up

```bash
npm ci
cp .env.example .env          # fill in from the owner; never commit .env
npm run start:dev             # :3001, prefix /api/v1
# AI agent (optional, for /ai and social auto-replies)
cd ai-agent && python -m venv .venv && . .venv/bin/activate && pip install -r requirements-dev.txt
```

## Branches

Branch from `development` (the default branch) and open the PR against it.
`main` is production (`api.raqmio.com`) and only receives PRs from `development`.

| Prefix | For |
|---|---|
| `feat/` | a new endpoint or capability |
| `fix/` | a bug fix |
| `chore/` | tooling, dependencies, repo hygiene |
| `docs/` | documentation only |
| `test/` | tests only |
| `perf/` | a performance improvement |
| `ops/` | CI/CD, deploy, infrastructure, cron |
| `compliance/` | privacy, data retention, legal, audit evidence |

Name it `<prefix><area>-<short-description>`, e.g. `fix/social-whatsapp-template-window`.

## Commits: Conventional Commits

```
<type>(<scope>): <imperative summary, ≤ 72 chars>

<body: WHY the change was made, what it affects, how it was checked>
```

Types: `feat`, `fix`, `chore`, `docs`, `test`, `perf`, `refactor`, `style`,
`build`, `ci`, `ops`, `compliance`, `revert`. Scope is the module (`social`,
`ai`, `billing`, `lifecycle`, `invoices`, `hr`, `db`, `deps`…). Breaking API
changes: `feat(api)!: …` plus a `BREAKING CHANGE:` footer, and the clients must be
updated first or in step. One topic per PR, small reviewable commits.

Optional local hooks check the message format and block `.env` files and
obvious secrets before they are committed:

```bash
npm run hooks:install                # sets core.hooksPath=.githooks for this clone (opt-in)
git config --unset core.hooksPath    # to turn them off again
```

## Gates — run before you ask for review

| Gate | Command | Pass = |
|---|---|---|
| Typecheck | `npm run typecheck` | 0 errors |
| Unit tests | `npm test` (or `npx jest <path>` while iterating) | all green |
| Build | `npm run build` | clean |
| Schema tests (SQL / migrations) | `PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=… ./supabase/tests/run.sh` (local Postgres 17) | all suites pass |
| AI agent (`ai-agent/`) | `python -m pytest` in `ai-agent/` | all green |
| e2e (when touching guards, RLS, webhooks) | `npm run test:e2e` | green |

Paste the real tail of each command's output into the PR. Test only with the QA
test account and local data, never a real business.

## Migrations

- One new file per change in `supabase/migrations/` (`YYYYMMDDHHMMSS_name.sql`),
  additive and idempotent where possible; new tables get RLS + grants in the same
  migration and a test in `supabase/tests/`.
- Business rules belong in SQL (`P0001` + a `hint` slug mapped in
  `src/common/db/db-error.ts`), not only in TypeScript: the anon key is public.
- Never `supabase db push` to production: the remote migration history has
  drifted (`supabase/repair_migration_history.sql`, `DEPLOYMENT.md`). The owner
  applies one reviewed migration at a time.

## CI

`.github/workflows/ci.yml` runs on every PR and on pushes to `main`,
`development` and `feat/**`: secret scan (gitleaks, full history), `build`
(typecheck + unit tests + build), `ai-agent` (pytest), `database` (schema tests
on Postgres 17), `e2e`, dependency review (PRs), npm audit (non-blocking) and
`stack-e2e` (non-blocking signal). **`ci-passed`** aggregates the blocking jobs
and is the **only required status check**
([.github/BRANCH_PROTECTION.md](.github/BRANCH_PROTECTION.md)).

## Dependencies (supply chain)

- Prefer what is already installed; a new dependency needs a reason in the PR.
- npm: exact versions (`.npmrc` `save-exact=true`), only releases **at least 3
  days old** (`.npmrc` `min-release-age=3`, enforced by npm ≥ 11.10 when it
  resolves versions; otherwise check `npm view <pkg> time`). Commit
  `package-lock.json`; CI installs with `npm ci`.
- pip (`ai-agent/`): exact `==` pins in `requirements*.txt`, also at least 3 days
  old (check the release date on PyPI).
- Dependabot opens grouped minor/patch PRs weekly (npm, pip, GitHub Actions) with
  the same 3-day cooldown; majors come one by one and need a changelog read.
- GitHub Actions are pinned to a full commit SHA with a `# vX.Y.Z` comment.

## Review rules

- Every PR is reviewed by someone other than its author (agent-written work: the
  lead/QA reviewer). Do not approve your own work.
- Reviewers check: tenant isolation (`forUser` + RLS, never a new `admin()` use
  outside CLAUDE.md's allowlist), role checks (`@Roles` + RLS), webhook signature
  verification and idempotency, no secret in responses or logs, migration safety
  and rollback, and the gate evidence.
- Changes to `.github/`, `.gitleaks.toml`, `.npmrc`, `package*.json`,
  `vercel.json`, `supabase/`, guards, billing, Meta auth or `ai-agent/` need the
  code owner ([.github/CODEOWNERS](.github/CODEOWNERS)).
- PRs are squash-merged; the squash title is a Conventional Commit.
