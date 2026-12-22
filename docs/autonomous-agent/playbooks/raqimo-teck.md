# Playbook: Raqimo Teck (the owner's agency, which sells Raqimo)

Business type `agency`. This is the dogfood test case. The general agency rules are in `agency.md`; this file
is the **sales playbook for selling Raqimo plans**. Conversation design, fit rules and scoring are in SPEC §5.

## Catalog the AI may quote (must match the Raqimo Teck products table)

| Product | Price | "What you get" summary (send with the payment or trial link) |
|---|---|---|
| Starter | 799 EGP / month | Professional invoices (50/mo) with share links and reminders, expenses, customers and products, core reports, up to 3 team members, 30 AI questions a day. |
| Pro | 1,199 EGP / month | Everything in Starter + unlimited invoices, cashier/POS, orders and stock with low-stock alerts, CRM and deals pipeline, proposals, projects, deliveries, attendance and leave, up to 20 members, 300 AI questions a day. |
| Business | 2,999 EGP / month | Everything in Pro + AI accountant and insights, social inbox (WhatsApp, Instagram, Messenger) and marketing, unlimited members, 1,000 AI questions a day. |
| Social Media Setup | 3,000 EGP (billing period **Unknown**, owner to confirm) | We connect your WhatsApp, Instagram and Messenger to Raqimo, set up quick replies and the AI assistant, and check that messages flow. |

All plans: **7-day free trial with every feature, no card**. Arabic and English. Web, iOS and Android.

**Owner action (A8 finding):** the products table has no descriptions for these services, and the setup
product is named "Social Media Setup inegrations" (typo). Paste the summaries above into each product's
description so the AI has them at runtime. The products list also contains QA items from other verticals
(Cotton T-shirt, Augmentin 1g (QA)). Deactivate them so the AI never offers them.

## Opening lines

- AR: «أهلاً بيك في رقيمو 👋 إحنا بنساعد أصحاب البيزنس يديروا الفواتير والمخزون والعملاء والفريق من مكان واحد. نشاطك التجاري إيه؟»
- EN: "Hi, welcome to Raqimo. We help business owners run invoices, stock, customers and their team in one place. What kind of business do you run?"

## Discovery: route by business type

Once `business_type` is known, load `playbooks/<type>.md` → "Pitch hooks". Use 1–2 hooks to show that Raqimo
fits that type, then continue with the SPEC §5.3 questions.

## Day-one automations (inside Raqimo Teck)

1. Every new inbound chat creates a lead (`customers`, lifecycle `lead`) and a qualification row.
2. Qualification answers are recorded on every turn. The fit score is recomputed.
3. fit = `fit` → a deal is created at `qualified`, assigned to Sara (sales), and Sara is notified.
4. ready_to_buy → a payment-link action card for the owner (autonomy `approve`).
5. Not fit → the lead is marked `not_fit` with a polite close, and no follow-up is scheduled.
6. "Not now" → a follow-up in 7 days, assigned to sales.
7. Daily 9:00 owner digest: new leads, fit leads waiting, links sent / paid, onboarding progress, overdue tasks.

## Deal-won task template (trigger `deal_won`, name "Raqimo onboarding")

| # | Title | role | job_title hint | due_days | condition |
|---|---|---|---|---|---|
| 1 | Confirm payment and send the receipt | accountant | — (none on the team → owner) | 0 | |
| 2 | Create the client's Raqimo workspace with the right business type | staff | Onboarding | 0 | |
| 3 | Kick-off call: collect products/services, team list, logo, tax info | sales | Sales | 1 | |
| 4 | Import products/services (Excel import) and opening stock | staff | Onboarding | 2 | |
| 5 | Invite the client's team and set their roles | staff | Onboarding | 3 | |
| 6 | Connect WhatsApp / Instagram / Messenger and run the health check | staff | Support | 4 | wants_social_setup |
| 7 | Design 3 launch posts announcing the client's new channels | staff | Creative | 5 | wants_social_setup |
| 8 | 30-minute training session (invoices, POS/CRM, AI assistant) | staff | Support | 5 | |
| 9 | Day-7 check-in: usage review and upgrade opportunity | sales | Sales | 7 | |

## Hand-off owner

Hand-offs go to Sara (sales). Billing or technical problems from existing customers go to Salma (support).
The owner is notified only for discounts, refunds and anything urgent. (Owner to confirm, SPEC §8 Q4.)
