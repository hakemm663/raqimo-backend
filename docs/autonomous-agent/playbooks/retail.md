# Playbook: retail (retail & clothing stores)

Modules on by default: core + orders, pos, inventory, deliveries, attendance, tasks.
Typical team: 2–20. Roles `cashier`, `staff` (stock), `courier`, `sales`.

## A. Pitch hooks (Raqimo Teck selling to a retail store)

- Default plan: **Pro 1,199** (cashier screen, stock, orders, deliveries). **Business 2,999** if they sell through
  Instagram/WhatsApp DMs or have several branches/many staff.
- Hooks: "Barcode cashier with sizes and colours, returns and shift counts." "Low-stock warnings before your best
  seller runs out." "Instagram DMs become orders with delivery tracking."
- Typical objection: "I already have a POS." Answer: Raqimo adds stock, the CRM, the social inbox and team
  attendance in one app. Products import from Excel.

## B. Day-one automations for a retail store

1. DM asking "is this available / price?" → the AI answers from products (price, sizes/colours, stock>0 only)
   and offers to place the order.
2. Order confirmed → an order + a delivery task to a courier + a customer notification, with the order total from the catalog.
3. Low stock → a reorder task for the stock staff (role `staff`) and an owner alert.
4. End of shift → a cash count reminder to the cashier. Differences are flagged to the owner.
5. Weekly: top products, slow movers, sales by cashier.

## C. Qualifying questions for the store's leads (buyers in DMs)

| Key | EN | AR |
|---|---|---|
| `product` | Which item are you interested in (photo or name)? | مهتم بأنهي منتج (صورة أو اسم)؟ |
| `size_color` | Which size and colour? | المقاس واللون إيه؟ |
| `quantity` | How many pieces? | كام قطعة؟ |
| `delivery_or_pickup` | Delivery or pick up from the store? | توصيل ولا استلام من الفرع؟ |
| `address_area` | Delivery area? | منطقة التوصيل فين؟ |
| `contact_phone` | Phone number for the courier? | رقم للمندوب؟ |

Fit: the product exists and is in stock, and the area is inside the delivery zones. Hand off for wholesale,
custom orders, exchanges/returns disputes, or items not in the catalog.

## D. Templates

`deal_won` (wholesale/B2B order):

| Title | role | due_days |
|---|---|---|
| Confirm quantities and reserve stock | staff | 0 |
| Issue invoice / collect deposit | cashier (fallback accountant) | 0 |
| Pack the order | staff | 1 |
| Deliver and collect payment | courier | 2 |
| Follow up for a re-order | sales | 14 |

For normal DM orders, the order→delivery chain runs (B.2). A template is not needed there.
