# Playbook: furniture (furniture & home)

Modules on by default: core + proposals, crm, orders, inventory, deliveries, projects, tasks, attendance.
Typical team: 3–30. Roles `sales` (showroom), `staff` (workshop/installers), `courier`, `accountant`.

## A. Pitch hooks (Raqimo Teck selling to a furniture business)

- Default plan: **Pro 1,199** (quotations, CRM, orders, stock, deliveries, projects). **Business 2,999** if leads
  come mainly from Instagram/Facebook ads.
- Hooks: "Quote → deposit → production → delivery and installation, all tracked." "Deposits and remaining
  balances are never forgotten." "Showroom leads followed up automatically."
- Typical objection: "Every order is custom." Answer: quotations with line items and projects with tasks handle custom work.

## B. Day-one automations for a furniture business

1. An ad lead → the AI asks C and creates a lead with the room/item, budget and timeline.
2. A qualified lead → a draft quotation from the catalog (approval). Measurement visits are booked as a task for an installer.
3. Quotation accepted → a deal `won` → an invoice for the deposit + a project with the template below.
4. Remaining balance due before delivery → a reminder + a payment link (approval).
5. Owner digest: quotations waiting, deposits unpaid, deliveries this week.

## C. Qualifying questions for the furniture business's leads

| Key | EN | AR |
|---|---|---|
| `item_room` | Which piece or room are you furnishing? | بتفرش أنهي أوضة أو محتاج قطعة إيه؟ |
| `ready_or_custom` | Ready-made from our catalog or custom-made? | جاهز من المعروض ولا تفصيل؟ |
| `dimensions` | Do you have the room dimensions? | معاك مقاسات المكان؟ |
| `budget` | What budget range? | الميزانية في حدود كام؟ |
| `timeline` | When do you need delivery? | محتاج التسليم إمتى؟ |
| `address_area` | Delivery area? | منطقة التوصيل؟ |
| `visit` | Would you like a showroom visit or a measurement visit? | تحب تزور المعرض ولا نبعت حد ياخد المقاسات؟ |

Fit: the item is in the catalog or custom work is offered, the area is served, and the budget is at least the
cheapest matching item. Hand off for custom designs, price negotiation, or after-sales complaints.

## D. Deal-won task template (trigger `deal_won`)

| Title | role | job_title hint | due_days |
|---|---|---|---|
| Collect deposit and confirm the order | accountant | — | 0 |
| Measurement visit (if custom) | staff | Installer | 2 |
| Confirm final design/specs with the customer | sales | Showroom | 3 |
| Production / reserve stock | staff | Workshop | 14 |
| Collect remaining balance | accountant | — | 15 |
| Delivery and installation | courier | — | 16 |
| After-sales check-in and review request | sales | Showroom | 20 |
