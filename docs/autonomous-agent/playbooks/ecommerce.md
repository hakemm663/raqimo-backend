# Playbook: ecommerce (online stores)

Modules on by default: core + crm, orders, inventory, deliveries, tasks.
Typical team: 1–15. Roles `staff` (fulfilment), `sales` (customer service), `courier`.

## A. Pitch hooks (Raqimo Teck selling to an online store)

- Default plan: **Business 2,999** if they sell through Instagram/Facebook/WhatsApp DMs (social inbox + AI replies).
  **Pro 1,199** if orders come only from a website/marketplace.
- Hooks: "Every DM answered with price and stock, even at 2 am." "Orders → fulfilment → courier → paid, one
  timeline." "See which ad or post brought each customer (lead source)."
- Typical objection: "Shopify already does orders." Answer: Raqimo handles the DMs, COD collection, couriers,
  stock and accounting that Shopify doesn't for Egyptian social commerce.

## B. Day-one automations for an online store

1. DM/comment → a lead with the source (ad/post). The AI answers price/stock from products and asks C to close the order.
2. Order confirmed → an order + a fulfilment task (staff) + a delivery (courier), and the customer gets a confirmation.
3. COD not collected / delivery failed → a follow-up task for customer service.
4. Abandoned conversations (asked the price, didn't order) → one follow-up after 24h inside the messaging window (approval).
5. Weekly: sales by channel and ad, return rate, low stock.

## C. Qualifying questions for the store's leads

| Key | EN | AR |
|---|---|---|
| `product` | Which product (link, photo or name)? | أنهي منتج (لينك/صورة/اسم)؟ |
| `variant` | Size/colour/variant? | المقاس/اللون؟ |
| `quantity` | How many? | كام قطعة؟ |
| `address_area` | City and area for shipping? | المدينة والمنطقة للشحن؟ |
| `payment_method` | Cash on delivery or card? | الدفع عند الاستلام ولا كارت؟ |
| `contact_phone` | Phone for the courier? | رقم للمندوب؟ |

Fit: the product is in stock and the city is in the shipping zones. Hand off for returns/refunds, damaged items,
bulk/wholesale, or prices not in the catalog.

## D. Templates

`deal_won` (bulk / B2B order):

| Title | role | due_days |
|---|---|---|
| Confirm quantities and reserve stock | staff | 0 |
| Issue invoice / payment link | sales (fallback owner) | 0 |
| Pick and pack | staff | 1 |
| Hand to courier and share tracking | courier | 2 |
| Delivery confirmation + review request | sales | 4 |
| Re-order follow-up | sales | 21 |
