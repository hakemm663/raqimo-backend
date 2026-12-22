# Playbook: restaurant (restaurants & cafés)

Modules on by default: core + orders, pos, inventory, deliveries, attendance, tasks.
Typical team: 4–40. Roles `cashier`, `staff` (kitchen/waiters), `courier`.

## A. Pitch hooks (Raqimo Teck selling to a restaurant)

- Default plan: **Pro 1,199** (POS, orders, stock, deliveries, attendance/shifts). **Business 2,999** if they take
  orders on WhatsApp/Instagram or have more than 20 staff.
- Hooks: "WhatsApp orders answered in seconds with the menu and prices." "Shifts, check-in and cash counts per
  cashier." "Ingredient stock alerts before you run out."
- Typical objection: "We use delivery apps." Answer: direct orders on your own WhatsApp save the app commission.
  Raqimo tracks them to the door.

## B. Day-one automations for a restaurant

1. "Menu / price?" → the AI sends menu items and prices from products only, plus opening hours from knowledge.
2. An order in chat → the AI confirms the items, total and address → an order + a delivery task to a courier
   (owner approval at `approve` autonomy).
3. Table/event booking requests → a task for the manager (a hand-off for groups over 10).
4. Low ingredient stock → a reorder task. End of shift → cash count.
5. Daily: sales by item, by cashier and by channel. Weekly: best and worst sellers.

## C. Qualifying questions for the restaurant's leads

| Key | EN | AR |
|---|---|---|
| `order_items` | What would you like to order? | تحب تطلب إيه؟ |
| `delivery_or_pickup` | Delivery, pickup or dine-in booking? | توصيل ولا تيك أواي ولا حجز ترابيزة؟ |
| `address_area` | Delivery address/area? | العنوان/المنطقة؟ |
| `time` | Now or a specific time? | دلوقتي ولا في معاد معين؟ |
| `people` | (booking) For how many people? | (حجز) لكام فرد؟ |
| `contact_phone` | Phone number? | رقم التليفون؟ |

Fit: the items are on the menu, the area is in the delivery zone, and the time is within opening hours.
Hand off for allergies/dietary questions, complaints about an order, events/catering, or any item not on the menu.

## D. Templates

`deal_won` (catering / event order):

| Title | role | due_days |
|---|---|---|
| Confirm menu, guests and time | cashier (fallback owner) | 0 |
| Collect deposit / issue invoice | cashier (fallback accountant) | 0 |
| Order ingredients | staff | 1 |
| Prepare and pack | staff | 2 |
| Deliver / set up at the venue | courier | 2 |
| Thank-you message and review request | owner | 3 |
