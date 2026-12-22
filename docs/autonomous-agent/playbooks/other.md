# Playbook: other (fallback)

Modules on by default: core + crm, tasks. Use this when `business_type` is `other` or unknown.

## A. Pitch hooks (Raqimo Teck selling)
- Default plan: **Starter 799**. Move to **Pro 1,199** or **Business 2,999** using SPEC §5.5 once the needs are known.
- Ask what they sell and to whom. If it matches one of the 8 types, switch to that playbook.

## B. Day-one automations
1. An inbound chat becomes a lead. The AI answers from the catalog and knowledge only, and asks C.
2. Qualified → a deal + a follow-up task for the owner. Won → an invoice and the template below.
3. A weekly summary of unpaid invoices and open deals.

## C. Qualifying questions
| Key | EN | AR |
|---|---|---|
| `need` | How can we help you? | نقدر نساعدك في إيه؟ |
| `product` | Which product or service? | أنهي منتج أو خدمة؟ |
| `timeline` | When do you need it? | محتاجه إمتى؟ |
| `contact_phone` | Best number to reach you? | رقم نتواصل عليه؟ |

Hand off on anything not in the catalog or knowledge.

## D. Deal-won task template
| Title | role | due_days |
|---|---|---|
| Confirm order details with the customer | owner | 0 |
| Issue invoice | owner (fallback accountant) | 0 |
| Deliver product/service | staff (fallback owner) | 3 |
| Follow up and ask for a review | owner | 7 |
