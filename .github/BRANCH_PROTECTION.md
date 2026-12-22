# Branch protection — `main` and `development`

Branch protection is a **GitHub repository setting**, not code, so it must be
applied in the GitHub UI or via `gh`/API by a repo **admin**. This document is
the source of truth for what those settings should be.

Branch model for Raqimo:

- **`main`** — production. Only ever updated by a reviewed PR from `development`.
  This is what deploys to `api.raqmio.com`.
- **`development`** — integration branch. Feature branches (`feat/*`) PR into here.

The CI workflow (`.github/workflows/ci.yml`) ends in an aggregate job
**`ci-passed`** that `needs` every blocking job — `secret-scan` (gitleaks),
`build` (typecheck + unit tests + build), `ai-agent` (pytest), `database`
(schema tests), `e2e`, `dependency-review` (PRs only) and `npm-audit` — and fails
if any of them failed or was cancelled. **Require only `ci-passed`** on both
branches: adding or renaming a job then never needs a settings change, and a job
skipped on purpose never blocks a merge. `stack-e2e (non-blocking)` is not in
`ci-passed` and must not be required.

---

## Recommended settings

### `main` (production — strictest)

| Setting | Value |
|---|---|
| Require a pull request before merging | ✅ |
| Required approvals | **1** (team) / **0** (solo — see note) |
| Dismiss stale approvals on new commits | ✅ |
| Require conversation resolution before merging | ✅ |
| Require status checks to pass | ✅ → **`ci-passed`** |
| Require branches to be up to date before merging | ✅ |
| Require linear history | ✅ (optional, keeps history clean) |
| Do not allow force pushes | ✅ |
| Do not allow deletions | ✅ |
| Include administrators | ✅ (enforce on admins too) |

### `development` (integration — slightly looser)

Same as `main`, except:
- Required approvals: **0–1** (0 is fine for a solo maintainer so you're not blocked)
- Require linear history: optional
- Include administrators: optional (leave off so you can hotfix quickly)

> **Solo-maintainer note:** GitHub won't let you approve your own PR. If you're
> the only developer, set **required approvals to 0** on the branch you merge
> yourself, but **keep the `ci-passed` status check required** — that's what actually
> guards quality. Turn approvals up to 1 once a teammate joins.
> Turn on *Require review from Code Owners* (`.github/CODEOWNERS`) at the same time.

---

## Apply via the UI

Repo → **Settings → Branches → Add branch ruleset** (or **Add classic branch
protection rule**) → target `main`, tick the boxes above, and under *Require
status checks* search for and add **`ci-passed`**. Repeat for `development`.

> The `ci-passed` check only appears in that list **after** the CI workflow has
> run at least once with it. Push this branch / open the PR so CI runs, then add
> the check. If `build` was required before, replace it with `ci-passed`.

## Apply via `gh` (classic protection API)

Run as a repo admin. Replace nothing — owner/repo are filled in.

```bash
# --- main: require review (1) + ci-passed, enforce on admins, no force-push ---
gh api -X PUT repos/hakemm663/raqimo-backend/branches/main/protection \
  -H "Accept: application/vnd.github+json" --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "checks": [ { "context": "ci-passed" } ] },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "required_approving_review_count": 1,
    "dismiss_stale_reviews": true
  },
  "required_conversation_resolution": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "restrictions": null
}
JSON

# --- development: same guardrails, 0 approvals so a solo dev isn't blocked ---
gh api -X PUT repos/hakemm663/raqimo-backend/branches/development/protection \
  -H "Accept: application/vnd.github+json" --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "checks": [ { "context": "ci-passed" } ] },
  "enforce_admins": false,
  "required_pull_request_reviews": { "required_approving_review_count": 0 },
  "required_conversation_resolution": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "restrictions": null
}
JSON
```

To confirm afterwards:
```bash
gh api repos/hakemm663/raqimo-backend/branches/main/protection | jq '{checks: .required_status_checks.checks, admins: .enforce_admins.enabled}'
```

## Also recommended (repo settings)

- **Settings → General → Pull Requests:** enable *Automatically delete head
  branches* (tidies merged `feat/*`).
- **Settings → General:** disable *Allow merge commits* if you want squash-only
  history (optional).
- **Settings → Code security:** enable *Dependency graph* (the dependency-review
  job needs it; on by default for public repos), *Dependabot alerts*,
  *Dependabot security updates*, *Secret scanning* with **Push protection**, and
  *Private vulnerability reporting* (the issue chooser's "Report a security
  vulnerability" link uses it). This repo holds only `.env.example`, but scanning
  catches accidental leaks before they reach the history.
