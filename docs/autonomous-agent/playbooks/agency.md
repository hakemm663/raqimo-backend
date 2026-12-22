# Playbook: agency (agencies & studios)

Modules on by default: core + proposals, crm, projects, tasks, attendance.
Typical team: 3–30. Access roles `sales`, `staff`, `accountant`. Real functions live in job_title
(Account manager, Designer, Developer, Media buyer, Onboarding, Support).
The owner's own company Raqimo Teck is an agency. Its specific sales playbook is `raqimo-teck.md`.

## A. Pitch hooks (Raqimo Teck selling to an agency)

- Default plan: **Pro 1,199** (projects, CRM, proposals, attendance, up to 20 members). Recommend **Business 2,999**
  if they handle clients' social inboxes, want the AI accountant, or have more than 20 people.
- Hooks: "Proposal → won deal → project with tasks for each team member, automatically." "See who is overloaded
  before deadlines slip." "Retainers billed every month by recurring invoices."
- Typical objections: "We use Trello/Asana + Excel" → one place from the sale to the invoice, and the team sees
  only its tasks. "My team won't adopt it" → role-based screens, Arabic and mobile app.

## B. Day-one automations for an agency

1. Leads from social/website → CRM. The AI qualifies them with C and drafts a proposal from the service packages.
2. Deal won → a project from the deal + the template below. Tasks are auto-assigned by job title and workload.
3. Retainer clients → a recurring monthly invoice, with reminders on overdue.
4. Daily digest to the owner: overdue tasks per person, projects at risk, unpaid invoices, new leads.
5. Weekly: profitability per client (revenue vs. expenses tagged to the project).

## C. Qualifying questions for the agency's leads

| Key | EN | AR |
|---|---|---|
| `service_needed` | Which service are you looking for (branding, social media, ads, website, video)? | محتاج خدمة إيه (براندينج، سوشيال، إعلانات، موقع، فيديو)؟ |
| `company` | What is your company and industry? | اسم الشركة ومجالها إيه؟ |
| `goal` | What result do you want in the next 3 months? | عايز توصل لإيه في الـ ٣ شهور الجايين؟ |
| `engagement` | One-off project or a monthly retainer? | مشروع مرة واحدة ولا باقة شهرية؟ |
| `budget` | What monthly or project budget do you have? | الميزانية الشهرية أو للمشروع كام؟ |
| `timeline` | When would you like to start? | حابب نبدأ إمتى؟ |
| `decision_maker` | Who approves the proposal on your side? | مين اللي بيوافق على العرض عندكم؟ |

Fit: the service is offered, the budget is at least the minimum package, and the start is within 60 days.
Hand off for enterprise RFPs, custom pricing, or any request to talk to the account manager.

## D. Deal-won task template (trigger `deal_won`)

| Title | role | job_title hint | due_days |
|---|---|---|---|
| Send welcome + onboarding form | sales | Account manager | 0 |
| Issue first invoice / set the recurring retainer | accountant | — | 0 |
| Kick-off meeting and brief | sales | Account manager | 2 |
| Collect brand assets and access (pages, ad accounts) | staff | Onboarding | 3 |
| Strategy / content plan draft | staff | Strategist | 5 |
| First deliverables (designs/posts) | staff | Designer | 7 |
| Client review and approvals | sales | Account manager | 9 |
| Monthly report to the client | sales | Account manager | 30 |
