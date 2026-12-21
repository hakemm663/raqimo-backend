---
paths:
  - "src/modules/billing/**"
  - "test/e2e/billing-webhook.e2e-spec.ts"
---

Billing: Raqimo's own subscriptions (trial, paid plans) charged through Paymob. Not customer invoices (those are `invoices`/`payments`, marked paid by hand). Web page: raqimo-web `src/features/billing/SubscriptionPage.tsx`.

- Key files: `billing.controller.ts` (`GET /billing/plans` public; `subscription`, `access`, `checkout`, `checkout/:merchantOrderId`, `payments`, `cancel` for owner/admin; `POST /billing/webhook/paymob` public), `billing.service.ts` (`PLANS`, `applyCallback`, access/trial state), `paymob.service.ts` (intention + checkout URL, `verifyCallback`), `billing.emails.ts` (`subscriptionConfirmEmail`, `trialExpiryWarningEmail`).
- Prices live once in `PLANS`, in piastres (`amountCents`, 1 EGP = 100). The trial is auto-assigned (7 days) and hidden from the plan picker. Never take a price, plan or business from the client or from Paymob's unsigned `extras`: they come from the pending checkout row we created.
- Webhook invariants: `verifyCallback` runs BEFORE any field is read: HMAC-SHA512 over Paymob's documented field list in its exact order (`HMAC_FIELDS`), `PAYMOB_HMAC_SECRET`, `timingSafeEqual`; the hmac comes from the query string or the `hmac` header. `applyCallback` is idempotent (a transaction already recorded as successful returns `{ handled: true, idempotent: true }`), and a success whose signed `amount_cents` differs from the expected price does not activate a plan. It uses the service role (no user on a webhook), which CLAUDE.md allows only here.
- The redirect back to the app proves nothing: the client polls `GET /billing/checkout/:merchantOrderId` (read under the caller's RLS) until the webhook marked it `paid` / `failed`.
- `PAYMOB_ENABLED=false` refuses checkout with a log line (needs a verified merchant account + keys). Env: `PAYMOB_SECRET_KEY`, `PAYMOB_PUBLIC_KEY`, `PAYMOB_HMAC_SECRET`, `PAYMOB_CARD_INTEGRATION_ID`, `PAYMOB_BASE_URL`, `PAYMOB_INTENTION_PATH`, `PAYMOB_CHECKOUT_PATH`, optional `PAYMOB_REDIRECT_URL` / `PAYMOB_NOTIFICATION_URL`.
- Feature gating by plan (invoice quota, team size) is enforced in SQL (free-plan limit trigger), not only here.
- Test: `npx jest src/modules/billing` (`billing.status.spec.ts`, `billing.emails.spec.ts`), stack e2e `test/e2e/billing-webhook.e2e-spec.ts` (`E2E_STACK=1 PAYMOB_ENABLED=true`, local Supabase), `npm run build`. Never run a live payment; use Paymob test mode and test cards.
