# Production Deploy Checklist — Raqimo Backend v2 Business OS

**Branch:** `feat/v2-business-os` → `main`  
**Production API:** `https://api.raqmio.com/api/v1`  
**Production Supabase project:** `ylyxhzzwiyetkujwhflk`  
**AI agent:** separate Vercel project (Root Directory `ai-agent/`)

> Run every section in order. ✅ = automated / already done. ☐ = owner action needed.

---

## 1. Migrations (all applied ✅)

All migrations are already in production. The sequence below is the full history
in apply order — keep it for rollback reference.

| Version | Name | Status |
|---------|------|--------|
| 20260908000000 | pre_raqimo_base | ✅ prod |
| 20260909000100 | reconcile_live_schema | ✅ prod |
| 20260909000200 | fcm_token | ✅ prod |
| 20260917000100 | delete_own_account | ✅ prod |
| 20260918120000 | invoice_events | ✅ prod |
| 20260918130000 | invoice_events_realtime | ✅ prod |
| 20260918140000 | payment_methods_installments | ✅ prod |
| 20260918150000 | product_intelligence | ✅ prod |
| 20260918160000 | notifications_fcm | ✅ prod |
| 20260918170000 | public_invoice_business_id | ✅ prod |
| 20260918180000 | cfo_fiscal | ✅ prod |
| 20260918190000 | harden_functions | ✅ prod |
| 20260919120000 | fix_paid_event_trigger_enum | ✅ prod |
| 20260919135158 | product_autocatalog | ✅ prod |
| 20260922000100 | contact_messages | ✅ prod |
| 20260922000200 | account_deletion_requests | ✅ prod |
| 20260922000300 | business_logo_storage | ✅ prod |
| 20260928000100 | home_analytics | ✅ prod |
| 20261001000100 | production_hardening | ✅ prod |
| 20261001000200 | expense_receipts | ✅ prod |
| 20261001000300 | reports_consistency | ✅ prod |
| 20261001000400 | canonical_remediation | ✅ prod |
| 20261001000500 | void_invoice_repair | ✅ prod |
| 20261212000100 | public_client_count | ✅ prod |
| 20261213000100 | business_os_spine | ✅ prod |
| 20261213000200 | role_scoped_access | ✅ prod |
| 20261213000250 | commerce_stock_checkout | ✅ prod |
| 20261213000300 | os_notifications | ✅ prod |
| 20261213000400 | workspace_collections | ✅ prod |
| 20261213000500 | hr_documents_storage | ✅ prod |
| 20261213000600 | hr_documents_self_read | ✅ prod |
| 20261213000700 | hr_core | ✅ prod |
| 20261213000800 | leave_recorded_by_manager | ✅ prod |
| 20261214000100 | crm_core | ✅ prod |
| 20261214000200 | social_meta | ✅ prod |
| 20261214000300 | crm_overview_fix | ✅ prod |
| 20261215000100 | social_quick_replies | ✅ prod |
| 20261216000100 | work_management | ✅ prod |
| 20261217000100 | inbox_assignment_sla | ✅ prod |
| 20261218000100 | meta_channel_health | ✅ prod |
| 20261219000100 | lead_attribution | ✅ prod |
| 20261220000100 | crm_scoring_alerts | ✅ prod |
| 20261221000100 | recurring_invoices | ✅ prod |
| 20261222000100 | payment_reminders | ✅ prod |
| 20261223000100 | expense_budgets | ✅ prod |
| 20261224000100 | reports_tax | ✅ prod |
| 20261225000100 | stock_ops | ✅ prod |
| 20261226000100 | hr_payroll | ✅ prod |
| 20261228000100 | ai_insights | ✅ prod |

**Rollback:** migrations that add columns with `add column if not exists` or create new tables
are forward-only. To undo:
- **New table:** `drop table if exists public.<table> cascade;`
- **New column:** `alter table public.<table> drop column if exists <col>;`
- **New RPC:** `drop function if exists public.<name>(...);`
- Run these inside `begin; ... commit;` and remove the row from `supabase_migrations.schema_migrations`.

---

## 2. Environment variables — `raqimo-backend` Vercel project

Go to Vercel → raqimo-backend → Settings → Environment Variables. All values in
`.env.example` must be set for Production. Required before deploying:

| Variable | Action |
|----------|--------|
| `SUPABASE_URL` | ✅ already set |
| `SUPABASE_ANON_KEY` | ✅ already set |
| `SUPABASE_SERVICE_ROLE_KEY` | ✅ already set — **never expose this to a client** |
| `API_PREFIX` | set to `api/v1` |
| `PORT` | set to `3000` (Vercel uses this) |
| `CORS_ORIGINS` | set to `https://raqmio.com,https://www.raqmio.com,https://app.raqmio.com` |
| `APP_PUBLIC_URL` | set to `https://app.raqmio.com` |
| `API_PUBLIC_URL` | set to `https://api.raqmio.com` (no trailing slash, no /api/v1) |
| `CRON_SECRET` | ☐ generate: `openssl rand -hex 32` — set same value in Vercel Cron config |
| `AI_AGENT_URL` | ☐ set after ai-agent is deployed (step 3) |
| `AI_AGENT_KEY` | ☐ generate: `openssl rand -hex 32` — set same value in ai-agent project |
| `SOCIAL_TOKEN_KEY` | ☐ generate: `openssl rand -hex 32` — encrypts Meta tokens at rest |
| `META_APP_ID` | ☐ from Meta App Dashboard |
| `META_APP_SECRET` | ☐ from Meta App Dashboard — **server only** |
| `META_VERIFY_TOKEN` | ☐ any random string — paste in Meta → Webhooks → Verify token |
| `META_GRAPH_VERSION` | set to `v26.0` |
| `FIREBASE_PROJECT_ID` | ☐ `hasebha-b398b` (or new project) |
| `FIREBASE_CLIENT_EMAIL` | ☐ from Firebase service account JSON |
| `FIREBASE_PRIVATE_KEY` | ☐ from Firebase service account JSON (keep `\n` escapes) |
| `MAILJET_API_KEY` | ☐ from Mailjet dashboard (optional — email notifications) |
| `MAILJET_SECRET_KEY` | ☐ from Mailjet dashboard |
| `PAYMOB_ENABLED` | set to `false` until Paymob merchant is verified |

---

## 3. AI agent deploy (`ai-agent/` → separate Vercel project)

☐ Create a new Vercel project (or use the existing one):
1. Framework: **Other**
2. Root Directory: `ai-agent`
3. Build command: _(leave blank — Vercel uses `vercel.json`)_
4. Set environment variables:
   - `AI_AGENT_KEY` = same value as in the backend Vercel project
   - `GROQ_API_KEY` = from [console.groq.com](https://console.groq.com)
   - `RAQIMO_API_URL` = `https://api.raqmio.com/api/v1`
   - `AGENT_MODEL` = `llama-3.3-70b-versatile`
   - `AGENT_VISION_MODEL` = `qwen/qwen3.8-27b` (or current best)
5. Deploy and copy the deployment URL.
6. ☐ Set `AI_AGENT_URL` in `raqimo-backend` Vercel project to the deployment URL (no trailing slash).

---

## 4. Code deploy

☐ Ensure all checks pass locally:
```bash
npm run typecheck   # 0 errors
npm test            # 299 tests pass
npm run build       # 0 build errors
node /path/to/pglite/run-all.mjs  # 24 schema tests ok
cd ai-agent && pytest -q          # 32 tests pass
```

☐ Open a PR: `feat/v2-business-os` → `main`

**PR description must note:**
- This is the v2 Business OS: all features from Phase A through Phase F.
- All migrations are already applied to production.
- After merge, Vercel auto-deploys from `main`.

☐ Merge the PR.

Vercel will build and deploy automatically within ~2 minutes.

---

## 5. Post-deploy verification

After deploy, run these in order:

```
GET https://api.raqmio.com/api/v1/health
```
Expected: `{"status":"ok","database":"reachable","features":{"ai":true,...}}`

```
GET https://api.raqmio.com/api/v1/workspace/context
  Authorization: Bearer <owner-jwt>
  X-Business-Id: <business-id>
```
Expected: `200` with module list including `hr`, `commerce`, `social`, `ai`.

```
POST https://api.raqmio.com/api/v1/jobs/run-daily
  Authorization: Bearer <CRON_SECRET>
```
Expected: `200` with `{date, pushed, ...}`. This runs: invoice marking, installment reminders, AI expiry, CRM sweep, recurring invoices, channel health, ad spend sync.

If `GET /health` returns `"database":"unreachable"`, the `SUPABASE_*` env vars are wrong.  
If `"features":{"ai":false}`, `AI_AGENT_URL` or `AI_AGENT_KEY` is not set.

---

## 6. First-use steps (per business)

These are one-time actions each business does after the new API is live:

| Action | How |
|--------|-----|
| Import workspace data (tasks/projects) | Owner/admin calls `POST /api/v1/work/import` once — the web can do it on first open |
| Set up payment reminders | Invoices → Reminders → turn on and choose WhatsApp template |
| Connect WhatsApp/Instagram/Facebook | Social → Channels → Connect (requires `META_WA_CONFIG_ID`) |
| Enable recurring invoices | Invoices → Recurring → create a schedule |

---

## 7. Rollback procedure

If the deploy breaks the API:

1. In Vercel: Deployments → find the last good deployment → "Promote to Production".
2. No migration rollback needed (all schema changes are additive / backward-compatible with the old build `1a1c55e`).
3. If a new RPC is broken: apply the rollback SQL via `supabase db query --linked --project-ref ylyxhzzwiyetkujwhflk --file <file>` and patch with a new migration.
