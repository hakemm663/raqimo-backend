# Autonomous business agent: database (A4)

Status: **written and validated locally. NOT applied.** Each migration goes to production
only after the owner approves it, one file at a time, using the steps in §5.

Prod facts these files depend on (read-only checks on `ylyxhzzwiyetkujwhflk`, 2026-12-22):
Postgres 17.11. Extensions: pgcrypto, uuid-ossp, no pgvector. `member_role` =
owner, admin, accountant, viewer, sales, courier, staff, cashier. **No `leads` table**:
a lead is a `customers` row (`lifecycle_stage` lead/prospect, `lead_status`,
`lead_score*`). None of the new table or function names exist yet. Migration history
ends at `20270101001500` and has known gaps, so `supabase db push` must never be used.

## 1. Files and apply order

| # | File | Creates / changes | Depends on |
|---|------|-------------------|------------|
| 1 | `20261222000200_business_profiles.sql` | table `business_profiles`, fn `os_business_profile_guard` | businesses, has_business_role, is_business_member |
| 2 | `20261222000300_business_knowledge.sql` | table `business_knowledge` (+GIN tsv), fn `search_business_knowledge` | businesses, touch_updated_at |
| 3 | `20261222000400_lead_qualifications.sql` | table `lead_qualifications`, fn `os_lead_qualification_guard` | customers, social_conversations, deals, os_same_business |
| 4 | `20261222000500_task_templates.sql` | table `task_templates`, fn `os_task_template_guard` | businesses |
| 5 | `20261222000600_payment_links.sql` | table `payment_links`, fn `os_payment_link_guard` | invoices, deals, customers |
| 6 | `20261222000700_agent_notification_types.sql` | rebuilds `notifications_type_check` (live list plus 9 new types), replaces `claim_pending_pushes` | notifications |
| 7 | `20261222000800_agent_memories.sql` | **optional**: table `agent_memories`, fn `os_agent_memory_guard` | customers, business_members |

The files don't depend on each other, so they can be applied in any order. Apply them
1→7 anyway. `20261222000100` was already taken by `payment_reminders`, so numbering
starts at 000200. These versions sort *before* the latest applied version
(`20270101001500`). That is fine for the `db query --file` method in §5. It also means
`db push` would refuse to run them, or would replay old files.

All seven files are **additive and idempotent**: `create table if not exists`,
`add constraint` inside `duplicate_object` guards, `create index if not exists`,
`create or replace function`, `drop policy/trigger if exists` and then create. Nothing is
dropped or renamed and no existing row is rewritten. File 6 is the only one that touches
an existing table. It adds the CHECK as `NOT VALID` and then runs `VALIDATE`. The table
had 202 rows at the time of the check. File 6 also refuses to run if it can't read the
live list (fewer than 40 types parsed). That way it can never shrink the list.

Locks: new tables take only a short `SHARE ROW EXCLUSIVE` lock on the tables their foreign
keys point to (businesses 33 rows, customers 32, invoices 93, deals 2,
social_conversations 6). File 6 takes a short `ACCESS EXCLUSIVE` lock on notifications.
The wrapper in §5 sets `lock_timeout = '5s'`, so a busy table makes the apply fail cleanly
instead of queueing behind traffic.

## 2. ERD (new tables → existing)

```
businesses 1─1 business_profiles          (PK = business_id)
businesses 1─* business_knowledge         (GIN on tsv; unique (business_id, content_hash) where hash not null)
businesses 1─* lead_qualifications *─1 customers (UNIQUE customer_id: one per lead)
                                    *─1 social_conversations (nullable, set null)
                                    *─1 deals                (nullable, set null)
businesses 1─* task_templates             (UNIQUE (business_id, name))
businesses 1─* payment_links *─1 invoices (NOT NULL, cascade)
                              *─1 deals, customers (nullable, set null)
businesses 1─* agent_memories             (optional; subject_id → customers.id | auth user, by scope)
```

Columns (snake_case; A5 maps them to camelCase):

- **business_profiles**: business_id PK, website_url (http(s) only, ≤2048), about (≤8000),
  ideal_customer (≤4000), qualifying_questions jsonb array (≤30, items `{key, question, required?}`;
  strings are tolerated), sales_playbook jsonb object (≤64 KB, may hold `auto_send_payment_links`),
  ai_autonomy `suggest|approve|auto` (default approve), knowledge_status `idle|learning|ready|failed`,
  knowledge_error (≤1000), knowledge_pages int, knowledge_updated_at, updated_by, created_at, updated_at.
- **business_knowledge**: id, business_id, source_url, kind `page|product|faq|policy|manual`,
  title (≤300), content (1..20000), content_hash (≤128), tsv (generated: title weight A and
  content weight B, `'simple'` config so Arabic and English both work), created_by, created_at, updated_at.
- **search_business_knowledge(p_business_id, p_query, p_limit=6)** returns
  `(id, kind, title, source_url, snippet ≤600, rank)`. It first matches all words
  (websearch syntax). If nothing matches, it matches any word. The limit is clamped to 1..20.
  It is `SECURITY INVOKER`, so RLS applies when it is called with a user JWT. With the service
  role, the caller **must** pass the request's scoped business id.
- **lead_qualifications**: id, business_id, customer_id UNIQUE, conversation_id, deal_id,
  answers jsonb object (≤32 KB), fit `fit|not_fit|unknown`, fit_score 0..100,
  stage `new|qualifying|qualified|ready_to_buy|not_fit|won|lost`, next_action jsonb object
  `{type, question_key?, reason?}`, missing_questions jsonb array, recommended_offer (≤500),
  source `ai|manual`, updated_by, created_at, updated_at. Writes are upserts `on conflict (customer_id)`.
- **task_templates**: id, business_id, name (1..120, unique per business), trigger
  `deal_won|invoice_paid|project_created|lead_qualified|manual`, business_type, items jsonb array
  (≤50), active, created_by, created_at, updated_at. A trigger checks every item:
  `title` (1..200, required); `role` (optional: null or a member_role); `due_days` or `dueDays`
  (integer 0..365, required); optional `description` (≤2000), `priority`
  (`none|low|medium|high|urgent`), `estimate_minutes` (0..100000) and `job_title` (≤80, a hint
  matched against business_members.job_title, because roles control access and don't say
  "designer"). A bad item raises P0001 with hint `task_template_invalid`. To create tasks without
  duplicates, use the existing `tasks.import_ref` (unique per business), e.g.
  `tpl:<template>:<deal>:<idx>`.
- **payment_links**: id, business_id, invoice_id (NOT NULL), deal_id, customer_id, provider
  `paymob`, mode `test|live` (default test), amount_cents (>0), currency (ISO-3, default EGP),
  status `created|sent|paid|expired|cancelled|failed`, url (https only), provider_ref (unique per
  provider), provider_order_id, expires_at, sent_at,
  sent_via `whatsapp|messenger|instagram|email|sms|copy`, paid_at, created_by, created_at, updated_at.
- **agent_memories** (optional): id, business_id, scope `business|customer|user`, subject_id
  (null only for business scope), key `^[a-z0-9_.:-]{1,80}$`, value (≤2000), source
  `ai|owner|system`, confidence 0..1, expires_at, created_at, updated_at.
  Unique per (business, scope, subject, key).
- **notifications.type**: adds `lead_qualified, lead_ready_to_buy, payment_link_sent,
  payment_link_paid, project_created, ai_needs_approval, knowledge_ready, knowledge_failed,
  needs_attention`. Push notifications also go out for: lead_ready_to_buy, payment_link_paid,
  project_created, ai_needs_approval, needs_attention.

Rules enforced by guard triggers, not only by TypeScript. All of them raise P0001 with a hint:

| Rule | Hint |
|------|------|
| A linked customer, conversation, deal or invoice must belong to the same business | `cross_business_reference` |
| Only the **owner** may change `ai_autonomy` or `sales_playbook.auto_send_payment_links`. An admin JWT is refused; the service role (auth.uid() null) passes. On INSERT/upsert, a non-owner may not send a non-default autonomy or that key, so A5 strips both fields for non-owners | `ai_autonomy_owner_only` |
| A user JWT may never insert a paid link, mark one paid, or change amount, mode, url, provider refs or paid_at. Only the service role can (backend create and the Paymob webhook). A paid link never goes back to another status and can't be deleted | `payment_link_locked` / `payment_link_paid` |
| A template or profile can't move to another business | `cross_business_reference` |

## 3. RLS matrix (R = read, W = insert/update/delete)

`has_business_role` treats `cashier` as `staff`. anon has no grants on any new table.
service_role has all grants and bypasses RLS, so backend jobs (webhooks, the inbound AI
path, the crawler when run as admin) must scope by business id themselves.

| Table | owner | admin | accountant | viewer | sales | staff | cashier | courier |
|-------|:-----:|:-----:|:----------:|:------:|:-----:|:-----:|:-------:|:-------:|
| business_profiles | RW¹ | RW | R | R | R | R | R | R |
| business_knowledge | RW | RW | R | R | R | R | R | – |
| lead_qualifications | RW | RW | – | R | RW | – | – | – |
| task_templates | RW | RW | R | R | R | R | R | R |
| payment_links | RW² | RW² | RW² | – | RW² | – | – | – |
| agent_memories (opt.) | RW | RW | – | – | – | – | – | – |
| search_business_knowledge() | rows of business_knowledge it can read ||||||||

¹ Only the owner may change autonomy and auto-send. ² Within the payment_links guard
(no marking paid, no editing amount or url).

Employee isolation, checked against live policies. Staff and couriers do **not** see
sales chats (social_conversations: owner/admin/viewer/sales) or lead qualifications.
Staff do not see invoices (restrictive `invoices_role_scope`) or payment links. Staff see
only the tasks assigned to them (`tasks_read`: managers, or `assignee_user_id = auth.uid()`).
Everything above is enforced in the database, so a web or mobile UI bug can't leak it.
Gap, already true before this work: `customers_read` lets every non-courier member,
**including staff**, read all customers. That's acceptable for onboarding staff who work
with clients. Restricting it is a separate product decision.

## 4. Rollback SQL (per file; run in reverse order)

Each rollback drops only what its file created. Rolling back 1–5 and 7 deletes data
stored in those tables, so export it first if it matters.

```sql
-- 7 agent_memories
drop table if exists public.agent_memories;
drop function if exists public.os_agent_memory_guard();

-- 6 notification types: put back the 53-type list and the previous push list
alter table public.notifications drop constraint if exists notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type = any (array[
  'invoice_viewed','payment_received','overdue_alert','installment_due','subscription_activated','account_health','invoice_created','overdue_digest','general','order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed','deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned','followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low','team_joined','task_mention','task_comment','conversation_assigned','inbox_sla_breached','channel_error','channel_token_expiring','deals_stale','followups_overdue','invoice_recurring_created','invoice_recurring_failed','budget_warning','budget_exceeded','expense_unusual',
  'welcome','trial_day','trial_ended','proposal_accepted','proposal_rejected','proposal_expired','proposals_expiring','delivery_arriving',
  'shift_difference','pos_return','till_discount','batch_expiring','batch_expired']::text[])) not valid;
-- (rows that already use the 9 new types would fail VALIDATE: delete or retype them first, e.g.
--  update public.notifications set type = 'general' where type in ('lead_qualified','lead_ready_to_buy','payment_link_sent','payment_link_paid','project_created','ai_needs_approval','knowledge_ready','knowledge_failed','needs_attention');)
alter table public.notifications validate constraint notifications_type_check;
create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low',
                                  'task_mention','task_comment','conversation_assigned','inbox_sla_breached',
                                  'channel_error','channel_token_expiring','deals_stale','followups_overdue',
                                  'invoice_recurring_created','invoice_recurring_failed',
                                  'budget_warning','budget_exceeded','expense_unusual')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

-- 5 payment_links
drop table if exists public.payment_links;
drop function if exists public.os_payment_link_guard();

-- 4 task_templates
drop table if exists public.task_templates;
drop function if exists public.os_task_template_guard();

-- 3 lead_qualifications
drop table if exists public.lead_qualifications;
drop function if exists public.os_lead_qualification_guard();

-- 2 business_knowledge
drop function if exists public.search_business_knowledge(uuid, text, int);
drop table if exists public.business_knowledge;

-- 1 business_profiles
drop table if exists public.business_profiles;
drop function if exists public.os_business_profile_guard();

-- history rows (only for the files rolled back)
delete from supabase_migrations.schema_migrations
 where version in ('20261222000200','20261222000300','20261222000400','20261222000500',
                   '20261222000600','20261222000700','20261222000800');
```

## 5. How to apply (lead runs it, only after the owner approves each file)

This is the same method used for earlier prod migrations. Each file runs in one
transaction together with its history row, so it lands completely or not at all.

```bash
cd ~/Developer/raqimo-backend
REF=ylyxhzzwiyetkujwhflk
OUT=/private/tmp/claude-501/s/826630778306/scratchpad/a4/apply   # any scratch dir
mkdir -p "$OUT"
for f in 20261222000200_business_profiles 20261222000300_business_knowledge \
         20261222000400_lead_qualifications 20261222000500_task_templates \
         20261222000600_payment_links 20261222000700_agent_notification_types \
         20261222000800_agent_memories; do
  v=${f%%_*}; n=${f#*_}
  { echo "begin;"; echo "set local lock_timeout = '5s';"
    cat "supabase/migrations/$f.sql"
    echo "insert into supabase_migrations.schema_migrations (version, name) values ('$v', '$n') on conflict (version) do nothing;"
    echo "commit;"; } > "$OUT/$f.apply.sql"
done
# Then ONE file per approval:
supabase db query --linked --project-ref $REF --file "$OUT/20261222000200_business_profiles.apply.sql"
# …repeat for 000300 … 000700 (and 000800 only if the AI layer uses agent_memories)
```

Verify after applying (read-only):

```bash
supabase db query --linked --project-ref $REF "select c.relname, c.relrowsecurity,
  (select count(*) from pg_policies p where p.tablename = c.relname) as policies
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in
  ('business_profiles','business_knowledge','lead_qualifications','task_templates','payment_links','agent_memories')"
supabase db query --linked --project-ref $REF "select version, name from supabase_migrations.schema_migrations where version like '20261222%' order by 1"
supabase db query --linked --project-ref $REF "select count(*) from regexp_matches((select pg_get_constraintdef(oid) from pg_constraint where conname='notifications_type_check'), '''([a-z0-9_]+)''', 'g')"   -- expect 62
```

Expected: each table has `relrowsecurity = t` and 2 policies, the history rows are present,
and the constraint holds 62 types (53 + 9).

## 6. Validation evidence

- **Executed:** all 7 files applied **twice** (idempotency check) to PGlite 0.6.3
  (Postgres 19, wasm, a copy already in the local npx cache, nothing new installed). Underneath
  was a stub of the live objects they depend on: roles, auth.uid(), member_role, businesses,
  business_members, customers, deals, invoices, social_conversations, notifications with the
  live 53-type CHECK, and the live definitions of is_business_member, has_business_role,
  os_same_business, os_reject_cross_business and touch_updated_at. Then the RLS matrix above
  was checked for all 8 roles across 2 businesses, along with the guard rules, search
  (English AND match, Arabic OR fallback, junk input, cross-business, courier) and the
  notification list. **155 PASS, 0 FAIL.**
  Harness and output: `raqimo-agent-room/evidence/a4/` (`run.mjs`, `stub.sql`, `pglite-migration-rls-test.txt`).
- **Observed (prod, SELECT only):** Postgres 17.11. None of the new names exist. The
  notification CHECK parses to 53 types with the same regex file 6 uses. Row counts are in §1.
- **Not done:** no write of any kind to prod. Prod is 17 and the test ran on 19, and every
  feature used here has existed since PG 12 (generated columns, websearch_to_tsquery).
