## Summary

<!-- What changes for the clients (web, mobile) and the people using Raqimo? One topic per PR. "Closes #123". -->

## Why

<!-- The problem or decision behind it. Link the issue, docs/API_CONTRACT.md section, the web/mobile PR that depends on it. -->

## How it was tested

<!-- Paste the real tail of each command's output. Evidence labels: Executed / Observed / Inferred. -->

- [ ] `npm run typecheck` is clean
- [ ] `npm test` is green (scope: `npx jest <path>` for the touched modules)
- [ ] `npm run build` is clean
- [ ] `./supabase/tests/run.sh` passes against a local Postgres 17 (any migration or SQL change)
- [ ] `python -m pytest` in `ai-agent/` is green (agent changes)
- [ ] Exercised the endpoint locally (`:3001`) with the QA test account; RLS checked with a second business / a lower role

```text
<!-- gate output tails here -->
```

## API / contract changes

<!-- New or changed endpoints, DTO fields, error hints, events. Is it backwards compatible with the
     web and mobile builds that are live right now? docs/API_CONTRACT.md / openapi.json updated? -->

## Screenshots (if a client-visible change)

<!-- Emails, PDFs, or the client screen this unlocks. Otherwise delete this section. -->

## Risk and rollback

<!-- What could break, for whom? Rollback = revert + redeploy on Vercel. A migration: is it additive and
     safe to leave in place on rollback? Is the rollback SQL written? Order of deploys (DB → API → clients)? -->

- Risk:
- Rollback:
- Deploy order:

## Checklist

- [ ] No secrets, tokens or `.env` values in code, tests, fixtures, logs or screenshots
- [ ] Business data goes through `forUser(jwt)` + RLS; any new `admin()` use is justified in CLAUDE.md's allowlist
- [ ] Supabase errors go through `dbError()`; user input never interpolated into `.or()` filters
- [ ] Migrations reviewed: additive/idempotent, RLS + grants on new tables, schema tests added, NOT yet applied to production (owner applies)
- [ ] Webhooks verify their signature before reading a field and are idempotent on replay
- [ ] New dependencies pinned to an exact version published at least 3 days ago (`npm view <pkg> time`)
- [ ] Docs updated (`CLAUDE.md`, `docs/`, `.claude/rules/`, `.env.example` for new env names)
- [ ] Commits follow Conventional Commits (`feat(scope): …`)
