# Playbook: freelancer

Modules on by default (`TYPE_PRESETS.freelancer`): core + proposals, crm, projects, tasks.
Typical team: 1 person (owner), sometimes 1–2 subcontractors (`staff`).

## A. Pitch hooks (Raqimo Teck selling to a freelancer)

- Default plan: **Starter 799**. Recommend **Pro 1,199** if they need proposals, a CRM pipeline or projects, or
  send more than 50 invoices a month.
- Hooks: "Send a quote, turn it into an invoice in one click, and get paid through a shareable link."
  "Payment reminders chase late clients for you." "See which client actually makes you money."
- Typical objection: "I just use Excel or Word." Answer: proposals → invoices in seconds, with reminders built in.

## B. Day-one automations for a freelancer's own business

1. A lead from WhatsApp/Instagram becomes a CRM lead, and the AI asks the questions in C.
2. A qualified lead gets a draft proposal from the services catalog (card for the owner).
3. Proposal accepted → a deal `won` → a project + tasks from the template below.
4. The invoice is sent when the project starts or at the milestone. Reminders go out at +3, +7 and +14 days overdue.
5. A weekly summary: unpaid invoices, hours/projects in progress, best clients.

## C. Qualifying questions for the freelancer's leads

| Key | EN | AR |
|---|---|---|
| `service_needed` | Which service do you need? | محتاج خدمة إيه بالظبط؟ |
| `scope` | Can you describe the job in a few lines (size, pages, deliverables)? | ممكن توصف الشغل في سطرين (الحجم/المطلوب)؟ |
| `deadline` | When do you need it delivered? | محتاجه يتسلم إمتى؟ |
| `budget` | What budget do you have in mind? | الميزانية في حدود كام؟ |
| `references` | Do you have examples or references you like? | عندك أمثلة أو ريفرنس عاجبك؟ |
| `decision_maker` | Will you approve the work, or someone else? | حضرتك اللي هتوافق على الشغل ولا حد تاني؟ |

Fit: the service is in the catalog, the deadline is at least the minimum lead time (owner setting, default 3 days),
and the budget is at least the cheapest matching service. Hand off when the scope is custom or unclear after 2 questions.

## D. Deal-won task template (trigger `deal_won`)

| Title | role | due_days |
|---|---|---|
| Send welcome message and collect the brief/assets | owner | 0 |
| Issue deposit invoice (50%) | owner | 0 |
| Draft first version | staff (fallback owner) | 3 |
| Client review round | owner | 5 |
| Final delivery and final invoice | owner | 7 |
| Ask for a testimonial/review | owner | 10 |
