# Raqimo Web — Fix Pass Prompt (Intelligence Engine go-live)

> **Paste this into Opus in the `raqimo-web` repo.** Work on `development`, verify, then PR → `main`.
> **The backend is correct and already live on `https://api.raqmio.com`** (verified end-to-end). Every bug below is in the web app. Do **not** change API shapes — fix the web to match the real, deployed contracts documented here. `VITE_API_URL` must be `https://api.raqmio.com/api/v1`.

You are the senior front-end engineer. Six concerns, in priority order. Each names the exact file(s) I found the bug in.

---

## 1. 🔴 Broken invoice share/pay link → "Not Found" (highest priority)

**Symptom:** shared links open `https://raqmio.com/pay/INV-2026-0006` → "Not Found". The customer never sees the invoice, so nothing is tracked.

**Root cause:** the web hardcodes the link as `https://raqmio.com/pay/<invoiceNumber>` — wrong domain (`raqmio.com`, not the app) **and** it passes the invoice *number* where the route expects the secure *token*. The backend rejects a non-token path segment → 404.

**The one correct link** is the token URL the backend already returns: `https://app.raqmio.com/i/<public_share_token>`. Invoice numbers are **not** globally unique and must never key a public link.

**Fix — stop hand-building URLs. Use the backend, which flips draft→sent, logs the "sent" event, and returns the canonical url:**
```ts
const res = await raqimoApi.sendInvoice(invoice.id);   // or shareInvoice(id) for already-sent
// res.data = { url, token, invoiceNumber, total, currency }
const shareUrl = res.data.url;                          // https://app.raqmio.com/i/<token>
```
If you must build it client-side, use the token, never the number:
`https://app.raqmio.com/i/${invoice.publicShareToken}` (already mapped in `AppContext.tsx:224`).

**Replace the hardcoded URLs in:**
- `src/components/modals/ShareInvoiceModal.tsx:33` — `const invoiceUrl = \`https://raqmio.com/pay/${…invoiceNumber}\``
- `src/components/tabs/InvoicesTab.tsx:268-269` — WhatsApp reminder text `https://raqmio.com/pay/${inv.invoiceNumber}`
- `src/utils/formatters.ts:336-337` — hardcoded `https://raqmio.com/pay/INV-2026-003`
- Any other `raqmio.com/pay/` occurrence (grep the repo).

**WhatsApp reminders:** the backend endpoint `POST /ai/whatsapp-reminder { invoiceId, language }` now returns `{ message, whatsappUrl, payUrl }` where `message` already contains the correct `/i/:token` link and `payUrl` is that link. Prefer using the backend `message`/`payUrl` over composing text in the web.

**Drafts:** a draft invoice has no public link (backend returns 404 by design). Always `sendInvoice(id)` (draft→sent) before showing a share sheet. New invoices already default to `sent`, so this mainly affects old drafts.

**Legacy `/pay/:seg` route (`App.tsx:40`):** it currently treats the segment as a token. Keep `/i/:token` as canonical. For `/pay/:seg`, if `seg` matches a hex token, resolve it; if it looks like an invoice number, show a friendly "this link format is retired" message rather than a raw 404.

---

## 2. 🔴 Live customer preview not updating

**Why:** because of #1 the customer never loaded the real page, so the backend never logged a view. Once #1 is fixed this largely resolves — `src/components/PublicInvoiceView.tsx:50` already calls `GET /public/invoices/:token`, and that call logs `viewed` server-side (verified in production).

**Also add the owner-side live timeline** on the invoice detail:
1. Initial load: `GET /invoices/:id/timeline` → array of `{ id, type, channel, meta, created_at }`, newest first. Types: `sent → delivered → link_opened → viewed → pdf_downloaded → paid`.
2. Go live via Supabase Realtime (use the signed-in user's session; RLS scopes rows to the business):
```ts
supabase.channel('inv-'+id)
  .on('postgres_changes',
     { event:'INSERT', schema:'public', table:'invoice_events', filter:`invoice_id=eq.${id}` },
     ({ new: e }) => appendToTimeline(e))
  .subscribe();
```
Render a stepper that lights up in real time; animate the moment `viewed` arrives ("your customer is looking at it now").

---

## 3. 🔴 Notifications page shows 0 while the bell shows them

**Root cause (`src/context/AppContext.tsx:274`):** notifications live only in local React state, filled by realtime/optimistic `addNotification`. The persisted feed is never loaded, so `NotificationsTab` renders 0 even though the bell has live items.

**Fix:**
1. On app init (and on business switch) call `GET /notifications` and seed the same `notifications` state the bell reads. Map fields: `{ id, type, title_en, title_ar, body_en, body_ar, data, read_at, created_at }` → your `AppNotification` (pick `_ar`/`_en` by locale; `isRead = !!read_at`).
2. Subscribe to Realtime on the `notifications` table filtered to `user_id=eq.<auth uid>` and prepend inserts.
3. Wire actions to the backend: `PATCH /notifications/:id/read`, `PATCH /notifications/read-all`.
4. `NotificationsTab` must render from this shared state so the page and bell always agree.

---

## 4. 🟠 API client drops `unread` (bell count)

`src/lib/api.ts` `request()` returns `json?.data ?? json`, so for `GET /notifications` (`{ data:[…], unread }`) the wrapper collapses to the array and **`unread` is lost**. Fix `listNotifications` specifically: read the raw response so you keep both, e.g. return `{ items: json.data, unread: json.unread }`, or compute `unread = items.filter(n => !n.read_at).length`. Same care for any other `{data, …extra}` endpoint.

---

## 5. 🟠 FCM web push opt-in

The bell shows "Turn on browser notifications". Wire it: request permission → get the web FCM token (VAPID key from Firebase console → Cloud Messaging → Web Push certificates) → `POST /notifications/token { fcmToken, platform:'web' }`. Add `firebase-messaging-sw.js` for background messages. On sign-out: `DELETE /notifications/token { fcmToken }`. Project is `hasebha-b398b`.

---

## 6. 🟡 "Products & Profit" shows 0 (known, lower priority)

Products auto-track only when an invoice **line item carries a `productId`** (or a captured `costPrice`). Free-text lines don't catalog yet. Short term: when the user picks/creates a product in the invoice line editor, send `productId` (and optional private `costPrice`) on `POST /invoices`. Full auto-catalog from free-text descriptions is a backend enhancement (flag it to the backend team) — don't fake it in the web.

---

## Definition of done
- Sharing an invoice opens a working `app.raqmio.com/i/<token>` page on any device; the owner's timeline shows `viewed` in real time.
- Notifications page and bell show the same list; unread badge correct; mark-read persists.
- Web push opt-in registers a token (backend logs "FCM ready").
- No remaining `raqmio.com/pay/<number>` strings. `npm run build` clean. PR `development` → `main`.
