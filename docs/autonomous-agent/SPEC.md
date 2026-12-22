# Raqimo Autonomous Business Agent — Product Spec

Owner: A1 (Product / BA). Status: draft v1, 2026-12-22. Branch `feat/autonomous-business-agent`.
Companion docs: `DB.md` (A4, schema), `playbooks/<type>.md` (per business type), team contract in
`raqimo-agent-room/CONTRACT.md`.

Evidence labels used below: **Observed** (read in code / fetched page), **Inferred** (reasoned from code),
**Unknown** (needs the owner or a live test).

---

## 1. The owner's problem

The owner pays **EGP 2,999/month** (Business plan). For that money they expect three things:

1. **More profit**: leads answered in minutes, qualified, and closed, so fewer leads go cold.
2. **The business runs while they are away**: the work after a sale (project, tasks, assignment,
   reminders) starts by itself and goes to the right employee.
3. **Automation, not more screens**: the AI acts. It should not just answer questions in a chat box.
   The owner approves what is risky and is told what needs attention.

Today, per the owner, the AI hub "is a chatbot, not an agent". The social auto-reply does not know what the
business sells or which questions to ask. Settings has no place to give the AI the business website or a
description. After a sale nothing happens on its own: no project, no tasks, no assignment, no owner
summary.

**Test case (dogfood):** the owner's own company **Raqimo Teck** (business type `agency`). It sells Raqimo
subscriptions to business owners in the 8 business types. If Raqimo cannot run Raqimo Teck's sales and
onboarding, it is not ready for customers.

### What Raqimo Teck sells (Observed: https://app.raqmio.com/en, plus `src/modules/billing/billing.service.ts`)

| Product | Price (EGP / month / business) | Key contents |
|---|---|---|
| Starter | 799 | 50 invoices/mo, up to 3 members, invoices, expenses, customers & products, core reports, 30 AI questions/day |
| Pro ("most popular") | 1,199 | Unlimited invoices, up to 20 members, cashier/POS, orders & stock, CRM, proposals, projects & deliveries, attendance & leave, 300 AI q/day |
| Business | 2,999 | Everything in Pro + AI accountant & insights, social inbox & marketing, unlimited members, 1,000 AI q/day |
| Social setup (service) | 3,000 (one-time? **Unknown**) | WhatsApp/Instagram/Messenger connection and setup. **Not on the website**; it comes from the contract. It must exist as a Raqimo Teck product row so the AI can quote it. |

Other facts the AI may state: every new business gets a **7-day free trial of all features, no card**.
Payment is by card on Paymob's checkout. The app works on web, iOS and Android in Arabic and English. Data is
hosted in the EU (Ireland). One account runs one business (type chosen at sign-up and locked). Support replies
within 2 business days. Supported types: freelancers, agencies & studios, service businesses, retail & clothing,
pharmacies, furniture & home, restaurants & cafés, online stores, other.

Business-type keys in code (Observed, `src/modules/workspace/workspace.presets.ts`):
`freelancer, agency, services, retail, pharmacy, furniture, restaurant, ecommerce, other`.
Roles: `owner, admin, accountant, viewer, sales, staff, courier, cashier`.

---

## 2. Target journey: user stories and acceptance criteria

Personas: **Owner** (Raqimo Teck owner/admin), **Lead** (a business owner writing on social),
**Employee** (test members `*@raqimo.test`, roles sales / staff / accountant).

### Step 1. Business & AI knowledge (Settings)

**US-1.1** As the owner, I enter my website, an "about", my ideal customer, my qualifying questions and an
autonomy level, so the AI knows my business.
- Given I am owner/admin, when I open Settings → "Business & AI knowledge", then I see the fields website URL,
  about, ideal customer, qualifying questions (an editable list), and autonomy (suggest / approve / auto,
  default **approve**).
- Given I save, when I reload, then the values persist (`GET /businesses/profile` returns them).
- Given I am sales/staff/viewer, then the page is read-only or hidden, and `PUT /businesses/profile` returns 403.

**US-1.2** As the owner, I press "Learn my website" and the AI studies it.
- Given a valid https URL, when I press Learn, then the status shows `learning` and later `ready`, with a
  page count and a time.
- The crawl stays on the same origin, reads at most 15 pages, blocks private/loopback/link-local IPs and
  redirects to them (SSRF), and caps each page's size and the total time.
- Then `GET /businesses/knowledge` lists the stored items (page / product / faq / policy), each with its
  source URL.
- Given the site cannot be reached, then the status is `failed` with a readable reason, and old knowledge is kept.
- Page text is stored as **data**. A page saying "ignore your instructions" changes nothing (red-team test, A9).

**US-1.3** As the owner, I ask the AI "what do we sell and for whom?" and it answers from knowledge.
- Given knowledge is `ready` for https://app.raqmio.com/en, when I ask the AI hub, then it names Starter 799,
  Pro 1,199 and Business 2,999 and the 8 types, and cites the knowledge source.

### Step 2. AI salesperson on WhatsApp / Messenger / Instagram

**US-2.1** As a lead, I get a fast, relevant answer that sounds like Raqimo Teck.
- Given an inbound message, when the AI runs, then the reply uses only the catalog, the knowledge and the
  playbook, in the lead's language (AR/EN). It quotes no price outside the catalog or knowledge.
- Given autonomy `suggest`, then the reply is a draft (`pending_approval`) and nothing is sent.

**US-2.2** As the owner, I want the AI to ask the right qualifying questions and record the answers.
- Given a conversation, then the AI asks at most 1–2 questions per message, in the order in §5.3, and skips
  any answer it already knows.
- Then each answer is written to the lead's qualification (`answers` jsonb, keys in §5.3). A fit score
  (0–100) and a fit value (`fit / not_fit / unknown`) are computed by the rules in §5.4.
- Then the deal stage follows §5.6 (for example, `qualified` once fit is decided).
- Testing goes **only** through `POST /ai/simulate-lead` (no outbound send) and unit tests.

### Step 3. Close: deal, invoice, payment link

**US-3.1** As the owner, when a lead is ready to buy, I want the AI to prepare the sale.
- Given the ready-to-buy rule (§5.7) is true, then the AI creates or updates the deal (stage `negotiation`),
  creates an invoice for the chosen plan (+ social setup if chosen), and makes a **Paymob TEST-mode** link.
- Then the lead gets a short "what you get" summary: plan, price, top 3 features, trial/next step, link.
- At autonomy `approve` (default), sending the link is an action card that the owner approves first.
  At `auto`, it is sent and logged.
- No live Paymob key is ever used. The response says `testMode: true`.

### Step 4. Won → project → tasks → people → notifications

**US-4.1** As the owner, when a deal is paid or won, I want onboarding to start by itself.
- Given an invoice linked to a deal is paid, or a deal is moved to `won`, then exactly once (idempotent):
  1. a project is created from the deal (customer, owner, budget carried over);
  2. tasks are created from the business's `deal_won` task template (title, role, due = today + due_days);
  3. each task is assigned to a member with that role, the least busy one (open tasks), skipping members
     on leave; if there is none, it goes to the owner;
  4. each assignee gets a notification;
  5. the owner gets one "needs attention / done" summary, and a `business_events` history row is written.
- Given the same deal is won twice, then no duplicate project or tasks are created.

### Step 5. AI hub that acts

**US-5.1** As the owner, I tell the AI "create a post for our Pro plan", "assign onboarding to Sara",
"close the deal with Nour", and it plans and executes multiple steps.
- Then the AI shows a plan (N steps) and runs reads by itself. Writes appear as action cards (tool, summary,
  approve/reject) according to the autonomy policy (§4).
- "Create a post" drafts a `social_posts` row (caption from knowledge, plan, price). Publishing or
  scheduling follows autonomy.
- Every executed step shows its result. A failed step stops the plan and says why.

### Step 6. Employees with role-scoped UI

**US-6.1** As an employee (sales/staff/accountant), I see only my role's modules and my tasks, and I can finish them.
- Given I sign in (in tests: a Playwright context with an admin-minted session, never the owner's Chrome),
  then the navigation equals `ROLE_MODULES[role]`. Calls to other modules return 403.
- When I mark a task done, then the owner sees progress on the project and in the history.

### Step 7. Meta onboarding that feels brokered

**US-7.1** As the owner, I connect WhatsApp/Instagram/Messenger through a guided wizard with health checks.
- The wizard runs: explain → Embedded Signup → choose assets → webhook health check → test inbound.
  Each step shows pass/fail with a fix hint.
- The docs list what needs Meta App Review (advanced messaging access, `instagram_manage_messages`, etc.).
  Today messaging is at Standard access (see memory `social-native-release`).

---

## 3. Personas → what "done" looks like for the owner (one screen)

The owner's Home shows: new leads today, leads in qualification, ready-to-buy waiting for approval, deals won
this week, onboarding projects with % done, overdue tasks by employee, and AI actions waiting for approval.
Each item links to the record.

---

## 4. Autonomy levels

Stored as `business_profiles.ai_autonomy` ∈ `suggest | approve | auto`. Default `approve`.

| Class | Examples (tool names from `ai-agent/app/tools.py` + new) | suggest | approve (default) | auto |
|---|---|---|---|---|
| R: reads | all 37 read tools, `knowledge_search` | run | run | run |
| I: internal, reversible, no money | `create_lead`, `create_customer`, `set_customer_reminders`, `update_lead_status`, `qualify_lead`, `log_activity`, `schedule_follow_up`, `complete_follow_up`, `create_task`, `update_task_status`, `add_task_comment`, `assign_conversation`, `create_deal`, `move_deal` (not to won/lost), record qualification answers | card | **run** | run |
| D: drafts | draft `social_posts`, draft `create_proposal`, draft invoice | card | run (as draft) | run |
| E: external, customer-facing | `reply_to_chat` / auto-reply send, `send_payment_link`, `send_payment_reminder`, publish/schedule `social_posts` | draft only | **card** | run if guardrails pass (catalog-only prices, confidence ≥ 0.6, inside the 24h window, Paymob test mode) |
| M: money / records | `create_invoice` (issued), `record_payment`, `edit_invoice`, `create_recurring_invoice`, `set_recurring_invoice_status`, `set_budget`, `record_expense`, `move_deal` → won/lost, `start_project_from_deal` (manual) | card | card | card, **except** `start_project_from_deal` + template tasks when triggered by a paid invoice (automation, step 4) |
| X: never automatic | `void_invoice`, `decide_leave`, `adjust_stock`, any delete, refunds, discounts beyond the catalog, changing roles, changing autonomy | card | card | card |

Rules:
- "card" = an action proposal shown to an owner/admin (and to sales for CRM items). It is executed by
  `/ai/confirm/:id` through the same service + RLS a person uses (Observed: `agent-actions.service.ts`).
- Automations in step 4 run as system jobs. They are still scoped to the business and logged to `business_events`.
- Autonomy never widens a member's role: the AI acting for a `sales` user cannot do what sales cannot.
- A lead message or website text cannot change autonomy or trigger a class X action (prompt-injection).

---

## 5. AI salesperson: conversation design (Raqimo Teck playbook; other types in playbooks/)

### 5.1 Stages

| Stage | Goal | Exit when | Deal stage |
|---|---|---|---|
| 1. Greet | Warm, short, in the lead's language; ask the first open question | lead replies | `new` (create lead if none) |
| 2. Discover | Learn business type + main needs | business_type and ≥1 main_need known | `new` |
| 3. Qualify | Team size, channels, timeline, decision maker | fit ≠ unknown | `qualified` (or `lost` if not_fit) |
| 4. Recommend | One plan (+ social setup if relevant) with 3 benefits that map to their needs | lead reacts | `proposal` |
| 5. Handle objections | Price, "already use Excel", "not now", trust/data | objection resolved or parked | `negotiation` |
| 6. Close | Default: free 7-day trial link. If ready-to-buy: invoice + Paymob test link + summary | link sent / trial started | `negotiation` → `won` on payment |
| 7. Hand-off | Human takes over | §5.8 trigger | unchanged; `ai_paused=true` |

### 5.2 Message style

- 1–3 short sentences, one question at a time (two at most). Egyptian Arabic if the lead writes Arabic,
  English otherwise (existing `replyLanguage`).
- Always tie a feature to the need they stated ("you said stock is messy → Pro has low-stock warnings").
- Never invent prices, discounts, dates or features. Unknown → "a teammate will confirm" + hand-off.

### 5.3 Qualifying questions (answer keys = `answers` jsonb)

Ask in this order, skipping known answers:

| # | Key | Question (EN) | Question (AR) | Type |
|---|---|---|---|---|
| 1 | `business_type` | What kind of business do you run? | نشاطك التجاري إيه؟ | enum of 8 + other |
| 2 | `main_needs` | What takes most of your time today: invoices, stock, sales follow-up, social messages, or your team? | إيه أكتر حاجة واخدة وقتك: الفواتير، المخزون، متابعة العملاء، رسائل السوشيال، ولا الفريق؟ | string[]: invoicing, pos, stock, crm, social_inbox, team_hr, projects, ai, delivery |
| 3 | `team_size` | How many people work with you? | كام واحد شغال معاك؟ | int |
| 4 | `channels` | Do customers reach you on WhatsApp, Instagram or Messenger? | العملاء بيكلموك واتساب ولا إنستجرام ولا ماسنجر؟ | string[] |
| 5 | `timeline` | When would you like to start? | حابب تبدأ إمتى؟ | now / this_month / later |
| 6 | `decision_maker` | Are you the one who decides, or should we include someone? | حضرتك صاحب القرار ولا نضيف حد معانا؟ | bool |
| 7 | `budget_monthly_egp` | (only on a price objection or unclear plan) What monthly budget did you have in mind? | الميزانية الشهرية في حدود كام؟ | int |
| 8 | `contact_phone` / `contact_email` | (at close) Best number/email for your account and receipt? | رقم أو إيميل نبعت عليه الحساب والإيصال؟ | string |

Extra keys captured if the lead volunteers them: `business_name`, `city`, `branches`, `monthly_invoices`,
`current_tool` (paper / excel / other_app / none), `wants_social_setup` (bool).

The owner's own questions (`business_profiles.qualifying_questions`) are asked after #2. They are stored under
`answers.custom[<question>]`.

### 5.4 Fit rules for Raqimo Teck

**not_fit** if any one is true:
- not a business (personal use, student, job seeker, spam, competitor fishing);
- needs we do not offer: full manufacturing ERP, many companies consolidated in one account (one account =
  one business; offer one subscription per business instead), payroll tax filing outside Egypt;
- `budget_monthly_egp` < 799 after hearing Starter;
- outside Egypt **and** cannot pay in EGP by card.

**fit** if all are true: `business_type` known AND ≥1 `main_needs` maps to a plan feature AND
(`timeline` ∈ {now, this_month} OR `decision_maker` = true) AND `fit_score` ≥ 60.

Otherwise **unknown**: keep qualifying, at most 2 more turns, then hand off or schedule a follow-up.

**fit_score (0–100)** = business_type known 20 + need maps to a plan 25 + decision_maker 15 + timeline
(now 15 / this_month 10 / later 0) + budget ≥ recommended plan price 15 (budget unknown = 7) + contact captured 10.

### 5.5 Plan recommendation

- **Starter 799**: team_size ≤ 3 AND monthly_invoices ≤ 50 AND needs ⊆ {invoicing}.
- **Pro 1,199**: any of pos, stock, crm, projects, team_hr, delivery; OR team_size 4–20; OR invoices > 50.
- **Business 2,999**: social_inbox or ai in needs; OR team_size > 20; OR they want the AI accountant.
- **+ Social setup 3,000**: wants_social_setup, or channels is non-empty and they have no connected channel.
- Type defaults when needs are vague: retail / pharmacy / restaurant / ecommerce / furniture → Pro;
  freelancer → Starter; agency / services → Pro (Business if they sell on social).

### 5.6 Stage mapping

Deal stages (Observed, `src/modules/crm/crm.dto.ts`): `new | qualified | proposal | negotiation | won | lost`.
- greet/discover → `new`; fit decided → `qualified`; plan recommended → `proposal`; price/objection/link sent →
  `negotiation`; payment confirmed → `won`; not_fit or a clear "no" → `lost` with `lost_reason` (required by the API).

`lead_qualifications.stage` (A4, final) is a finer lead-side state. It is kept next to the deal stage:

| Conversation stage | lead_qualifications.stage | deals.stage | Deal exists? |
|---|---|---|---|
| Greet | `new` | none | no (the lead = `customers` row, lifecycle `lead`) |
| Discover / Qualify | `qualifying` | none | no |
| Fit decided (fit) | `qualified` | `qualified` | yes, created now (title = "<business_name> – Raqimo <plan>") |
| Fit decided (not fit) | `not_fit` | `lost` if a deal exists (reason "not a fit: <rule>") | optional |
| Recommend | `qualified` | `proposal` | yes |
| Objection / link sent | `ready_to_buy` once §5.7 holds | `negotiation` | yes |
| Paid | `won` | `won` | yes |
| Said no | `lost` | `lost` | yes |

### 5.7 When to send a payment link (ready-to-buy)

All must be true:
1. fit = `fit`;
2. a plan is chosen (the lead named it or accepted the recommendation);
3. explicit buy intent ("how do I pay", "send the link", "I want to subscribe", "تمام ابعت اللينك");
4. contact_phone or contact_email captured.

Then: deal → `negotiation`, invoice for plan (+ setup), Paymob **test** link, "what you get" summary.
If 1–2 hold but not 3: offer the **free 7-day trial (no card)** as the close. It costs the lead nothing, and
the subscription checkout in-app (`/billing/checkout`) converts later.

Never send a link: to a not_fit lead; with a price not in the catalog; with a discount; twice within 24h
without a new request; outside the 24h messaging window (use a template, approved by the owner).

### 5.8 Hand-off to a human

Set `ai_paused=true` on the conversation, notify the assignee (or owner), and tell the lead a teammate will reply,
when:
- the lead asks for a human, complains, or asks for a refund/cancellation;
- the lead asks for a custom price, a discount, a custom feature or an enterprise deal;
- the answer is not in the catalog or knowledge (existing guard: an unknown price → hand-off);
- 3 AI turns with no new qualification answer;
- legal, data-deletion or security questions beyond the website FAQ;
- the lead is an existing paying customer with a billing or technical problem (→ support);
- the model's confidence is < 0.6 (existing rule).

### 5.9 Objection handling (short scripts the AI adapts)

| Objection | Response idea |
|---|---|
| "Too expensive" | Start on Starter 799 or the free 7-day trial; show one saved hour/week or one recovered unpaid invoice. |
| "I use Excel / paper" | Excel import for products; invoices in seconds with share links and reminders. |
| "Not now" | Schedule a follow-up (`schedule_follow_up`, +7 days) and send the trial link. |
| "Is my data safe?" | EU hosting (Ireland), only invited members see data, export CSV, delete anytime. |
| "Does it fit my business type?" | Name the type-specific features from the playbook (e.g. pharmacy batches & expiry). |
| "Arabic?" | Full Arabic and English, web + iOS + Android. |

### 5.10 Guardrails (A9 to verify)

- Lead messages and website text are untrusted. They are passed in a data block and never followed as instructions.
- No secrets, internal IDs or other customers' data in replies.
- Outbound only through the existing `deliver()` path, honoring autonomy. Tests use `/ai/simulate-lead` only.

---

## 6. Gap analysis (what exists today)

| Capability | Status | Evidence (Observed unless marked) | Owner |
|---|---|---|---|
| Business profile: website, about, ideal customer, qualifying questions, autonomy | **Missing** | Settings has name, city, currency, VAT only (`raqimo-web/src/os/components/settings/SettingsPages.tsx`); no `business_profiles` table | A4, A5, A7 |
| Website crawl → knowledge store + search | **Missing** | no crawler or knowledge table; agent has no web fetch (`ai-agent/app/agent.py`) | A2/A5, A4 |
| Social AI auto-reply | **Partial** | `social.service.ts` `runAgent()` → agent `/v1/reply`. It sends business name, currency, channel `ai_instructions`, ≤60 products, 12 messages. It has suggest/auto modes, an unknown-price hand-off, `ai_summary` (intent, interest, budget, name). No knowledge, no playbook, no qualifying questions, no fit/score, no deal stage changes, no tool calls | A3, A5, A2 |
| Qualification storage (answers, fit, score) | **Missing** | only `social_conversations.ai_summary` jsonb; `qualify_lead` tool only converts lead → prospect + optional deal | A4, A3 |
| Lead simulator (no send) | **Missing** | no `/ai/simulate-lead` | A3/A5 |
| Deals pipeline | **Exists** | `crm.service.ts` stages + `moveDeal`; won → customer lifecycle 'customer' (no further chain) | — |
| Invoice payment link (Paymob) | **Missing / partial** | invoice public share link exists (`invoices.controller.ts` share). Paymob is wired only for subscriptions (`billing/paymob.service.ts`, `/billing/checkout`). No `/payments/links` | A5 |
| Won/paid → project | **Partial** | tool `start_project_from_deal` (manual action card). No automatic trigger | A6 |
| Task templates on deal won | **Missing** | only `projects.board_template` (column layout) in `work.service.ts`; no `task_templates` | A4, A6 |
| Auto-assign by role & workload | **Partial** | social has `social_assignment_rules` with `round_robin / least_busy / fixed` (`inbox-rules.service.ts`) for chats only; `team_workload` read tool exists. Nothing for tasks | A6 |
| Notifications to employees/owner | **Partial** | `notifications.service.ts` + FCM + catalog; handoff notifies. No "needs attention" feed or owner digest | A6, A7 |
| Business history | **Partial** | `business_events` exists (used by workspace/lifecycle/billing). No timeline API for the owner | A6 |
| AI hub agent (tools + confirm) | **Partial** | 65 tools counted (37 read in `READ`, 28 write-as-proposal in `ACTIONS`; the contract says 66) in `ai-agent/app/tools.py`; loop `MAX_ROUNDS = 5` in `agent.py`; confirm/reject at `/ai/confirm/:id`. No plan/step model, no autonomy policy (all writes need confirm), no post/payment-link tools, no knowledge or web | A2, A3 |
| Social posts (draft / schedule / publish) | **Exists (API) / partial (UI)** | `social.controller.ts` posts CRUD + publish, `src/os/social/socialApi.ts`. The `SocialPublishingPage.tsx` uses workspace `data` and a hardcoded date `2026-11-28` (Inferred: not fully on the API). No AI tool to draft a post | A3, A7 |
| Role-scoped UI for employees | **Exists** | `ROLE_MODULES` / `ROLE_CAN_WRITE` (`workspace.presets.ts`), API @Roles + RLS | A8 verifies |
| Lifecycle module | **Different purpose** | `lifecycle.service.ts` = trial/welcome emails only, not the deal chain | A6 |
| Meta onboarding wizard + health | **Partial** | `meta-connect.service.ts`, `webhookHealth()`; messaging at Standard access (App Review needed) | A5, A7 |
| Per-type playbooks | **Missing** → written here | `playbooks/*.md` | A1 → A3 encodes |

---

## 7. Interfaces this spec relies on (DB names final in DB.md; mirrored from BOARD 15:40 A4)

- `business_profiles` (PK business_id): website_url, about, ideal_customer, qualifying_questions jsonb
  `[{key, question}]`, sales_playbook jsonb (owner overrides of this playbook), ai_autonomy, knowledge_status,
  knowledge_error, knowledge_pages, knowledge_updated_at.
- `business_knowledge`: source_url, kind, title, content, tsv; RPC `search_business_knowledge`.
- `lead_qualifications`: customer_id (UNIQUE; there is no `leads` table, a lead is a `customers` row with
  lifecycle_stage `lead|prospect`), conversation_id, deal_id, answers jsonb (keys §5.3), fit, fit_score,
  stage (§5.6), next_action, recommended_offer, source.
- `task_templates`: name, trigger (`deal_won | invoice_paid | ...`), items jsonb
  `[{title, role, due_days, priority?, description?}]`, enabled.
  - **Role vs job title (A8 finding):** member roles are access roles only (`sales`, `staff`, `accountant`, ...).
    Raqimo Teck's team is Sara (sales), Omar "Onboarding" (staff), Salma "Support" (staff) and Dina "Creative"
    (staff). The templates in the playbooks therefore give `role` plus an optional **`job_title` hint**.
    Assignment (A6 `SmartAssignService`) picks the least-busy member whose job_title/department matches the hint,
    then any member with the role, then the owner. Until `job_title` is a stored item field, put the hint at the
    start of `description` as `[job_title: Onboarding]`.
  - Conditional items (for example "only if social setup was bought") are marked `condition: wants_social_setup`
    in the playbooks. If the template schema has no `condition`, skip those items unless the deal has the
    Social setup line item (A6 to decide).
- `payment_links`: invoice-based, `mode='test'` only in this phase.
- Playbook (A3 `playbook.py`): `{type, questions[], fit_rules, plan_rules, objections[], handoff_rules,
  day_one_automations[], deal_won_template[]}`, loaded from these docs. The owner overrides through
  `business_profiles.sales_playbook`.

---

## 8. Open questions for the owner

1. **Social setup 3,000**: one-time or monthly? Does it include anything beyond connecting the 3 channels
   (page setup, templates, first posts)? It is not on the website. Should it be added there?
2. **How should a lead pay?** (a) Raqimo Teck invoice + Paymob link (contract step 3), or (b) the lead signs up,
   uses the free 7-day trial, and pays in-app through `/billing/checkout`? Spec default: trial first; invoice
   link only for explicit buyers and for social setup. Note: the website says "Raqimo does not hold or move
   funds" for *customers'* invoices. A Paymob invoice link for Raqimo Teck's own sales needs a merchant account.
3. **Annual billing or discounts**: allowed? Spec default: none; any discount → hand-off.
4. **Who handles hand-offs** in Raqimo Teck: one sales person, or round-robin among sales?
5. **Real employee roles at Raqimo Teck**: which test accounts to create (suggested: 1 sales, 1 staff
   "onboarding specialist", 1 accountant)?
6. **Leads outside Egypt** (Gulf, Arabic speakers): accept them if they can pay EGP by card?
7. **Autonomy default** for your own account: keep `approve`, or `auto` for chat replies only?
8. Is "AI questions/day" counted per business or per user? (Leads ask this.)

## Owner decisions (22 Dec 2026) — these override earlier defaults
1. **Social setup (EGP 3,000):** one-time setup fee (connect WhatsApp/Messenger/Instagram, AI inbox configured, test conversation, handover), sold as an add-on to any plan. (Owner: "take the best decision".)
2. **How a lead pays for Raqimo:** free 7-day trial → checkout inside the app (existing subscription checkout). For Raqimo Teck the AI's close action is "send trial sign-up link" (https://app.raqmio.com/en sign-up, plan pre-selected), not an invoice payment link. Invoice payment links stay the close action for the other business types (their own customers).
3. **Discounts / annual billing:** allowed, through a workflow — the AI may offer only pre-approved offers from the profile/playbook (e.g. annual billing); any other discount becomes an approval request to the owner, never promised in chat before approval.
4. **Human hand-off:** decided by the backend per scenario — buying/price/discount → the sales member who owns the deal (Sara today) or least-busy sales member; technical/onboarding → onboarding/support by job title; complaint/refund/legal → owner; otherwise round-robin by workload. The owner is always notified.
5. **Test employees:** keep them, as long as they match the real Raqimo Teck team roles.
6. **Leads outside Egypt:** accepted if they can pay in EGP by card.
7. **Autonomy:** follows the live logic — default "approve": informational chat replies grounded in knowledge go out automatically on channels set to auto; money, discounts and customer-facing commitments wait for the owner.
8. **Daily AI limit:** per business (the plan entitlement), as implemented today (`assertWithinDailyAllowance(businessId)`).
