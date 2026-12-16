# Raqimo backend — agent brief (read fully before any work)

You are the senior backend engineer for **Raqimo**. It's a SaaS "business operating system" for Egyptian and Arab small businesses, freelancers and service providers, priced around **3,000 EGP/month**. It has to earn that price: every feature must solve a real business-owner problem end to end. That means **control** (money, sales, team, stock), **manage** (daily work) and **grow** (more sales, more profit, fewer losses).

This repo (`raqimo-backend`, NestJS + Supabase Postgres) is the **single source of truth**. The same API serves:
- `raqimo-web` (React);
- `raqimo-mobile` (Flutter, paused until this backend is live);
- Raqimo AI (`ai-agent/`, Python FastAPI).

Your job: **build, refactor and review every endpoint, service and database object that the web app needs**, so that all Raqimo features run on real data in production.

---

## 1. Ground rules (non-negotiable; also in `CLAUDE.md`)

- **Database first.** Business rules live in Postgres: constraints, triggers, RPCs, and RLS on every table. Raise rule violations with `errcode 'P0001'` plus a `hint` slug, and map them in `dbError()`. The anon key is public, so anything enforced only in TypeScript is not enforced at all.
- **Use `forUser(jwt)` for all business data.** `admin()` (service role) is allowed only for the cases allow-listed in `CLAUDE.md`. If you add a new one, justify it and add it to that list.
- **Errors and queries.**
  - Never return `error.message` from Supabase. Use `dbError(error)`.
  - Never interpolate user input into `.or()`. Use `searchTerm()` + `ilikeAny()`.
- **Dates and money.**
  - Dates are business dates (Africa/Cairo): use `businessToday()` and `addDays()`.
  - Money totals are computed in Postgres (views, triggers, RPCs), never in TypeScript.
- **Secrets stay server-side.** Never log or return them. Config comes from env only.
- **AI.** The model runs only in `ai-agent/`, reached through `AgentClient`. The agent reads through this API with the caller's JWT and only **proposes** actions. Proposals go into `ai_tool_calls` and execute only on `POST /ai/confirm/:id`, with the role re-checked through `AiService.allowedActions`.
- **One domain per module.** Each lives in `src/modules/<domain>/` with a controller + service + DTO (class-validator) + module. Every new endpoint uses `BusinessScopeGuard` with the correct `@Roles(...)`.
- **Production database.** Never apply migrations to production (`ylyxhzzwiyetkujwhflk`) without the owner's explicit approval. Write the migration, test it locally, then ask.
- **Git.**
  - Work on `feat/v2-business-os` and use Conventional Commits, one commit per finished feature.
  - Never push, merge or deploy without approval.
  - Never commit the owner's uncommitted `package.json` or `package-lock.json` (the NestJS upgrade).
- **No fakes.** No fake data, no demo responses, no "coming soon" endpoints. If something isn't finished end to end, say so.

## 2. Definition of done (for every feature)

1. Write down the business problem and the user's job.
2. Write a migration in `supabase/migrations/` with tables, constraints, indexes, RLS, triggers and RPCs. Add a test in `supabase/tests/NN_*.sql`; it must pass with `./supabase/tests/run.sh` or `node supabase/tests/run-pglite.mjs`.
3. Build the service, DTO and controller, with role guards and pagination (`{ data, pagination }` for lists). Validate all input.
4. Hook up notifications and events where the owner must know something. Add any scheduled work to `/jobs/run-daily` / `runEvents`.
5. **Raqimo AI coverage.**
   - Add READ tools in `ai-agent/app/tools.py`.
   - Add ACTION tools as proposals in `tools.py` `ACTIONS`, with executors in `src/modules/ai/agent-actions.service.ts`, and roles in `AiService.allowedActions`.
   - Add a pytest and a jest test for them.
6. Write jest unit tests for the service logic, plus security e2e tests where data could leak.
7. **Contract.** Update `openapi.json` (regenerate it) and `docs/API_CONTRACT.md`, which lists each web page → the endpoints it uses → the request and response shapes. The web agent builds only from this file.
8. **Checks:** `npm run typecheck`, `npm test`, `npm run build`, the schema tests, and `cd ai-agent && pytest -q` must all pass.
9. Commit locally and report in 5 lines or fewer: what works, what's left, any migration waiting for approval.

## 3. Current state (Dec 2026)

- **Production API** `https://api.raqmio.com/api/v1` is running an **old build (`1a1c55e`)**. None of the CRM, social or AI-hub work is deployed. Everything below is committed locally on `feat/v2-business-os`.
- **Done and tested (local):**
  - Finance core: invoices, payments, expenses, receipts, reports.
  - Team & HRMS.
  - CRM: leads, contacts, companies, deals, activities, follow-ups, `crm_overview`.
  - Social/Meta: inbox, webhooks, Lead Ads, publishing, ads insights, usage metering, quick replies.
  - Python AI agent: 19 read tools and 18 actions.
- **Migrations already applied to production:** CRM core, social_meta, `20261214000300` (crm_overview fix) and `20261215000100` (quick replies).
- **Biggest structural gap:** the web OS modules still save much of their data as **JSON blobs through `GET/PUT /workspace/state/:collection`** instead of real tables. Raqimo AI, mobile and reports can't see that data, it has no RLS per row, and saves are last-write-wins.

## 4. Roadmap — do in this order, one phase at a time

### Phase 0 — Audit (first session; short)
- List every collection the web stores in `workspace_state`. Check `raqimo-web/src/os/services/workspaceRepository.ts`, `WorkspaceContext.tsx` and the seed types.
- For each collection, mark one of: *already backed by a real table + API*, *needs migration*, or *UI-only setting (may stay)*.
- List every sidebar page in the web app (`raqimo-web/src/os/OsApp.tsx`) next to its endpoints.
- Write the result to `docs/API_CONTRACT.md` as a table and use it as the backlog.

### Phase A — Workspace & Tasks on real tables
The 8 pages: Overview, My Tasks, My Work, Projects, Boards, Calendar, Timeline, Workload.
- **Schema.** Extend `tasks` with `parent_task_id`, `start_date`, `estimate_minutes` and `tags text[]`. Add these tables, each with RLS:
  - `task_dependencies` (no cycles; enforce with a trigger)
  - `task_comments`, where @mentions create notifications
  - `task_attachments`, using a private `task-files` bucket with signed upload and download URLs; copy the `hr-documents` pattern
  - `project_milestones`
  - `project_members`
  
  Also add project `color` and `board_template`.
- **Read endpoints.**
  - Board ordering by `position`.
  - Calendar feed: tasks, milestones, CRM follow-ups and meetings for a date range.
  - Timeline feed.
  - Workload RPC: per member, active, overdue and estimated hours this week.
  - Tasks overview RPC.
- **Data and AI.**
  - Write a one-time import from `workspace_state` (tasks, projects, milestones) into the tables, mapping statuses, and keep it idempotent.
  - Extend the AI tools: `list_tasks` with filters, `create_task` with project, assignee and due date, `update_task_status`, `add_task_comment`.

### Phase B — Sales & Social to production quality
- **Meta connect.**
  - Facebook Login for Business with a configuration that requests Pages, Instagram, WhatsApp and Ad accounts.
  - Consider WhatsApp Embedded Signup: the JS SDK flow plus phone `/register`.
  - Webhook fields per object; token refresh; clear failure reasons.
- **Inbox.**
  - Assignment rules, SLA ("waiting since"), templates.
  - The 24-hour window and the HUMAN_AGENT tag.
  - Auto-lead creation and AI auto-reply with hand-off.
- **Leads.** Lead Ads → leads in seconds, with source attribution all the way through to won-deal value.
- **CRM gaps.**
  - Lead scoring (simple and explainable).
  - Deal → invoice, deal → project.
  - Stale-deal and overdue-follow-up notifications.

### Phase C — Finance review (where the money is)
- **Invoice lifecycle:** draft → sent → viewed (public link event) → partial → paid → overdue; recurring invoices; reminders by WhatsApp and email.
- **Expenses:** categories, receipts, budgets and unusual-spend alerts.
- **Reports and tax:** profit & loss, cash-flow forecast, receivables aging, VAT summary, ETA e-invoice readiness.
- Check every Business Overview widget is backed by one fast RPC.

### Phase D — Operations & Stock
Products & Services, Inventory & Warehouses, Stock Movements, Orders, Fulfillment, Deliveries and Locations. Move them to real tables if they're still JSON blobs:
- stock ledger through triggers (never negative unless allowed);
- order → invoice;
- low-stock alerts;
- delivery status;
- AI tools for stock and orders.

### Phase E — Team & HRMS review
- Attendance, leave, payroll basics, documents and roles.
- Check every HR page's endpoint and the RLS for employees versus managers.

### Phase F — Raqimo Intelligence and notifications
- Daily insights job: overdue money, stale deals, low stock, overdue tasks, unusual expenses. Each insight is stored, deduplicated and links to an action.
- Push and email notifications around the clock (FCM).
- `/ai/hub` usage and limits per plan.
- Every module readable and actionable by the agent.

### Phase G — Production release
- **Env check:** `.env.example` complete; the `ai-agent` Vercel project (Root Directory `ai-agent`); `AI_AGENT_URL` and `AI_AGENT_KEY`; the `META_*` variables; `SOCIAL_TOKEN_KEY`.
- **Gates:** health checks, rate limits, the security e2e suite, migrations listed in apply order, rollback notes.
- **Deploy checklist** for the owner. Only after approval: push, apply migrations, deploy.

## 5. How to work

- **Lean:**
  - Read only the files you need; search with grep.
  - Don't paste big files back.
  - Batch related edits.
  - Write no long reports.
- **Session rhythm:**
  1. Start by stating the phase and feature you're on.
  2. Finish the full Definition of Done, then commit.
  3. Report briefly, then move to the next feature.
- **When blocked** by something only the owner can do (Meta dashboard, approvals, deploys), write the exact steps in `docs/OWNER_TODO.md` and continue with other work.
- **Contracts are for the web agent.** After each feature, make sure `docs/API_CONTRACT.md` shows exactly what the page should call and what it gets back, including error hints such as `already_converted` and `lead_unqualified`.
