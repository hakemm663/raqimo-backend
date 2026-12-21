---
paths:
  - "src/email/**"
  - "src/modules/lifecycle/**"
  - "src/modules/jobs/**"
  - "src/modules/notifications/**"
  - ".github/workflows/notifications-sweep.yml"
  - "vercel.json"
---

Email, lifecycle and scheduled jobs: transactional email via Mailjet, owner lifecycle emails (welcome, trial reminders), push/feed notifications and the cron endpoints that drive them.

- Key files: `src/email/email.service.ts` (`EmailService.send`, Mailjet REST, `enabled`), `src/email/brand.ts`, `src/modules/lifecycle/lifecycle.service.ts` (`runAll`, `sendWelcomes`, `sendTrialDays`, `sendTrialEnded`, `ensureWelcome`), `lifecycle.emails.ts` (templates), `src/modules/jobs/jobs.controller.ts` + `jobs.service.ts` (`run-daily`, `run-events`, `run-lifecycle`), `src/modules/notifications/`, `.github/workflows/notifications-sweep.yml`, `vercel.json` (`crons`).
- Email self-disables when `MAILJET_API_KEY` / `MAILJET_SECRET_KEY` are missing: `send()` logs "Email disabled … dropped" with a masked address and returns `false`. Callers must treat `false` as not sent (never tell the user "sent" on false). Keys live only in env.
- Lifecycle idempotency: every send is first claimed in `lifecycle_emails` (unique per business + kind + Cairo day; `welcome` and `trial_ended` once ever), so overlapping or repeated runs never email twice; a failed delivery releases the claim to retry. `ensureWelcome` (called from `/me` for fresh memberships) is throttled per instance (`welcomeTried`) and checks `lifecycle_emails` first.
- Kinds: `welcome` (trial started in the last 3 days, from `run-events`), `trial_day` (daily during the trial when the owner was away 24h, and every day of the last 2), `trial_ended` (once, from `run-daily`). Dates are Cairo business dates.
- Cron auth: only `CRON_SECRET`, never a user JWT. Vercel Cron calls `GET` with `Authorization: Bearer <CRON_SECRET>`; other schedulers `POST` with `X-Cron-Secret`. Compare in constant time; jobs run with the service role (allowed: no user).
- Schedules: `vercel.json` runs `/api/v1/jobs/run-daily` at 04:00 UTC (Vercel Hobby allows daily crons only); the GitHub workflow `notifications-sweep` POSTs `/jobs/run-events` every 5 minutes (repo secrets `RAQIMO_API_URL`, `CRON_SECRET`; skips when unset; `concurrency` keeps one sweep at a time).
- Test: `npx jest src/modules/lifecycle src/modules/billing/billing.emails.spec.ts`, `npm run build`. Locally, call `POST /api/v1/jobs/run-lifecycle` with `X-Cron-Secret` and a `businessId` scope of the QA business; never run lifecycle sends against production data.
