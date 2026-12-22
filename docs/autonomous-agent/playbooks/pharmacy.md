# Playbook: pharmacy

Modules on by default: core + orders, pos, inventory (batches & expiry), deliveries, attendance, tasks.
Typical team: 2–15. Roles `cashier`, `staff` (pharmacists/assistants), `courier`.

## A. Pitch hooks (Raqimo Teck selling to a pharmacy)

- Default plan: **Pro 1,199** (POS, stock with batches and expiry, deliveries). **Business 2,999** for chains or
  heavy WhatsApp ordering.
- Hooks: "Batch and expiry tracking, with warnings before medicines expire." "WhatsApp orders → delivery with the
  courier's status." "Shift counts and attendance for every pharmacist."
- Typical objection: "We have a pharmacy system." Answer: Raqimo adds WhatsApp ordering, delivery tracking,
  team attendance and AI reports. Products import from Excel.

## B. Day-one automations for a pharmacy

1. WhatsApp "do you have X?" → the AI checks products/stock and answers availability and catalog price only.
2. A confirmed order → an order + a courier delivery task. A prescription item → a hand-off to a pharmacist before confirming.
3. Expiry within 60 days → a task to return/discount (owner approval) + a weekly expiry report.
4. Low stock → a reorder task.
5. Daily: sales by shift, cash differences, deliveries pending.

## C. Qualifying questions for the pharmacy's leads

| Key | EN | AR |
|---|---|---|
| `medicine` | Which medicine (name, strength) do you need? Or send a photo of the box/prescription. | محتاج دوا إيه (الاسم والتركيز)؟ أو ابعت صورة العلبة/الروشتة |
| `quantity` | How many boxes? | كام علبة؟ |
| `prescription` | Is it on a prescription? | الدوا بروشتة؟ |
| `delivery_or_pickup` | Delivery or pickup? | توصيل ولا هتستلم من الصيدلية؟ |
| `address_area` | Delivery area? | منطقة التوصيل؟ |
| `contact_phone` | Phone number? | رقم التليفون؟ |

**Safety rules (hard):** the AI never gives dosage, diagnosis, substitution or interaction advice. Any medical
question or prescription-only item goes to a hand-off to a pharmacist. Not fit: an item not in stock or not sold.

## D. Templates

`deal_won` (contract / bulk supply, e.g. a clinic):

| Title | role | due_days |
|---|---|---|
| Pharmacist reviews the item list | staff | 0 |
| Reserve stock (check batch expiry) | staff | 0 |
| Issue invoice | cashier (fallback accountant) | 0 |
| Deliver | courier | 1 |
| Schedule the monthly re-supply follow-up | sales (fallback owner) | 30 |
