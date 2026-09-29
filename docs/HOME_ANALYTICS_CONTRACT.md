# Home Analytics — API Contract & Definitions (v2)

**Status:** implemented on `feat/reports-home-analytics`.
**Audience:** the `raqimo-mobile` and `raqimo-web` agents binding the Home screen.

The backend is now the **single source of truth** for everything the Home screen
shows. Mobile and web must **delete their client-side aggregation** (no more
`listInvoices({limit:100})` maths) and bind 1:1 to the payloads below, so both
clients display identical, correct, pagination-independent numbers.

All routes are under `/api/v1`, business-scoped via the `x-business-id` header +
`Authorization: Bearer <supabase-jwt>`, and enforced by Postgres RLS.

---

## 1. Locked definitions

The canonical period is the **current calendar month vs last month** (both
clients use the same default). A `period` query param selects other windows; the
prior period is always the immediately-preceding window of equal length.

| Field | Definition |
|---|---|
| `revenue` | Σ `total` of **non-void** invoices **issued in the period** (includes `draft`). |
| `collected` | Σ `total` of **paid** invoices **issued in the period**. *Paid-invoice basis — this replaces the old Σ payments number.* |
| `expenses` | Σ `expense.amount` with `spent_at` in the period. |
| `net_profit` | `collected − expenses` (cash-ish / paid-invoice basis). |
| `collection_rate` | `clamp(round(collected / revenue × 100), 0, 100)`. Because `collected ⊆ revenue` (both anchored on `issue_date`), it can never exceed 100. |
| `outstanding` | Σ `(total − amount_paid)` over `sent` / `partial` / `overdue` — the true **remaining balance**, **point-in-time** (NOT period-scoped). |
| `outstanding_invoice_count` | count of those open invoices. |
| `*_change_pct` | `round((curr − prev) / abs(prev) × 100, 1)`. **Signed.** **`null`** when the prior period has no basis (`prev == 0`) so the client **hides the chip** instead of showing `0.0%`. |

> **Why these differ from the old `/reports/home-dashboard`:** it used a
> payments-based `collected` on a rolling-30-day window and returned `0.0` for
> change when the prior period was empty. That produced the 48,370 (mobile) vs
> 38,618 (web) hero mismatch and the dead "− 0.0%". The new definitions match
> what both clients already display, made canonical and computed server-side.

**Period presets** (`?period=`): `month` (default), `30d`, `quarter`, `ytd`,
`all`. A `?from=YYYY-MM-DD&to=YYYY-MM-DD` pair overrides the preset (`kind:
"custom"`). For `all`, the prior window is intentionally empty, so every
`*_change_pct` is `null`.

---

## 2. `GET /reports/home` — the authoritative payload

Query: `period?`, `from?`, `to?` (all optional; default `period=month`).

```jsonc
{
  "period": { "kind": "month", "from": "2026-09-01", "to": "2026-09-28", "granularity": "day" },
  "currency_code": "EGP",

  "revenue": 40000,          "revenue_change_pct": 5.1,
  "collected": 30000,        "collected_change_pct": 2.0,
  "expenses": 27500,         "expenses_change_pct": -1.2,
  "net_profit": 2500,        "net_profit_change_pct": null,   // null ⇒ hide chip

  "collection_rate": 75,
  "outstanding": 10000,
  "outstanding_invoice_count": 4,

  "trend": [                 // for the income-vs-expense chart
    { "date": "2026-09-01", "income": 1200, "expenses": 800 }
  ]
}
```

- `trend[].income` = Σ paid-invoice totals in the bucket (Σ trend.income == `collected`); `trend[].expenses` = Σ expenses. Bucketed daily (`month`/`30d`) or monthly (`quarter`/`ytd`/`all`) — see `period.granularity`.
- All four `*_change_pct` are `number | null`.

---

## 3. Home-widget → field mapping

| Home widget | Bind to | Endpoint |
|---|---|---|
| Net-profit hero ("Money you kept") | `net_profit`, `net_profit_change_pct`, `currency_code` | `GET /reports/home` |
| Revenue / Collected / Expenses stat cards | `revenue`, `collected`, `expenses` + their `*_change_pct` | `GET /reports/home` |
| Outstanding card | `outstanding`, `outstanding_invoice_count` | `GET /reports/home` |
| Collection-rate meter | `collection_rate` | `GET /reports/home` |
| Income-vs-expense chart | `trend[]` | `GET /reports/home` |
| Smart tips card | `insights[]` (ranked, bilingual) | `GET /ai/insights` |
| CFO — Money coming in | `expected_total`, `from_open_invoices`, `from_installments`, `overdue_amount` | `GET /reports/cash-flow-forecast` |
| CFO — Monthly position / burn | `monthly_revenue`, `monthly_expenses`, `monthly_net`, `burning`, `monthly_burn`, `runway_months` | `GET /reports/burn-rate` |
| Account readiness | `percent`, `completed`, `total`, `missing[]` (key + `labelEn`/`labelAr`) | `GET /notifications/account-health` |
| Top customers / debtors | see §5 | `GET /reports/top-customers` |

---

## 4. `GET /ai/insights` — the CFO insights engine

Query: `limit?` (default 3, max 10). One engine feeds the Home "smart tips" card
**and** (later) push notifications. Pure data — **no LLM call**. Returns an empty
list when there is genuinely nothing useful to say (calm state).

```jsonc
{
  "generatedAt": "2026-09-28T10:00:00.000Z",
  "count": 2,
  "insights": [
    {
      "id": "overdue_invoices",
      "severity": "high",              // high | medium | low
      "tone": "urgent",               // positive | info | warning | urgent
      "title": { "en": "3 invoices are overdue", "ar": "3 فواتير متأخرة" },
      "body":  { "en": "A quick reminder could bring in EGP 7,120.",
                 "ar": "تذكير بسيط ممكن يرجّعلك 7,120 EGP." },
      "action": { "type": "invoice", "target_id": null },  // invoice|customer|expense|reminder|profile|none
      "metric": { "key": "overdue_amount", "value": 7120, "currency": "EGP" }
    }
  ]
}
```

Clients render `title`/`body` for the active locale and route on `action.type`
(+ optional `action.target_id`). `metric` is provided so a client may reformat
the number.

### Insight catalogue & thresholds

Ranked by `tier × 1e9 + |money impact|` (tier dominates; amount breaks ties).
Thresholds live in `insights.engine.ts::THRESHOLDS` and are pinned by tests.

| `id` | Tier | Fires when | `action.type` |
|---|---|---|---|
| `overdue_invoices` | 5 | any overdue balance exists (urgent if a 90+ bucket has invoices) | `invoice` |
| `cash_burn` | 5 / 4.5 | spending > collected monthly (urgent if `runway_months < 3`) | `expense` |
| `top_debtor` | 4 | a customer has an open balance (urgent if oldest ≥ 90 days) | `customer` (`target_id` = customer id) |
| `low_collection` | 3 | `collection_rate < 70` and `revenue > 0` | `invoice` |
| `vat_reminder` | 3 | current month ∈ {Mar, Jun, Sep, Dec} | `none` |
| `spend_spike` | 2 | expenses up > 25% vs prior period (suppressed while `cash_burn` fires) | `expense` |
| `setup_gap` | 1.5 | account < 100% complete | `profile` (`target_id` = missing item key) |
| `net_positive` | 1 | `net_profit > 0` | `none` |
| `money_incoming` | 0.8 | `expected_total > 0` in the next 90 days | `none` |

---

## 5. Intelligence endpoints — fixes (Step 3)

- **`GET /reports/top-customers`** now also returns **`oldest_overdue_days`**
  (max days past due across the customer's open invoices). Existing
  `invoiced` / `outstanding` columns are unchanged. Row shape:
  `{ customer_id, name, invoiced, outstanding, oldest_overdue_days }`.
- **New `top_debtors(business_id, limit)` RPC** (point-in-time, not
  period-scoped): `{ customer_id, name, outstanding, oldest_overdue_days, overdue_count }`,
  ranked by open balance — the source for the "nudge your oldest debtor" insight.
- **`GET /reports/receivables-aging`** — unchanged, already correct:
  `[{ bucket, amount, invoice_count }]` with buckets
  `no_due_date | not_due | 1_30 | 31_60 | 61_90 | 90_plus`. *(The earlier bug was
  a client-side column read, not the RPC.)*
- **`GET /reports/expenses-by-category`** — unchanged, already correct:
  `[{ category, amount, share }]`.
- **`GET /reports/cash-flow-forecast?days=90`** and **`GET /reports/burn-rate`**
  — unchanged; consumed by the CFO cards and the insights engine.

---

## 6. Migration / versioning

- New RPCs in `supabase/migrations/20260928000100_home_analytics.sql`:
  `home_kpis`, `home_analytics`, `top_debtors`, and a **recreated** `top_customers`
  (additive column). All `SECURITY INVOKER` (RLS applies).
- **No breaking changes.** `GET /reports/home-dashboard` and every existing
  report keep working. Once both clients bind to `GET /reports/home` +
  `GET /ai/insights`, the old `home-dashboard` change-only consumption can be
  retired in a later cleanup PR.
- **Client migration:** delete the client-side KPI aggregation and the
  `home-dashboard` change fetch; read all headline figures from `GET /reports/home`
  and the smart-tips list from `GET /ai/insights`. Keep the CFO cards and account
  readiness bound to their existing endpoints.

---

## 7. AI narrative layer (Groq over the numbers)

Two endpoints turn the computed numbers into a short, plain-language, **bilingual
(EN + AR)** CFO note. The backend does the math; Groq only *phrases* it and never
invents a figure. Both **always return content** — a deterministic fallback when
the model is off/fails, and a **welcome** state for a business (or screen) with no
data yet — so no card ever gets stuck on "Try again".

Every response carries a `source`:

| `source` | Meaning |
|---|---|
| `ai` | Groq-written narrative, grounded in the DB figures. |
| `fallback` | Deterministic narrative built from the same figures (model off or unusable). |
| `welcome` | First-run state — no data yet. Friendly get-started copy + actions. |

Shared shape:

```jsonc
{
  "source": "ai",                     // ai | fallback | welcome
  "scope": "customers",               // only on /ai/analyze
  "generatedAt": "2026-09-28T10:00:00.000Z",
  "headline": { "en": "...", "ar": "..." },
  "summary":  { "en": "...", "ar": "..." },
  "actions":  [ { "en": "Send Fatma a reminder", "ar": "ابعت تذكير لفاطمة" } ]
}
```

### `GET /ai/audit` — Executive Financial Audit (the Home audit card)
No params. Grounded in `GET /reports/home` + `GET /ai/insights` for the current
month. Also returns `insights[]` (the same ranked list as `/ai/insights`). A
brand-new business gets `source: "welcome"`.

### `GET /ai/analyze?scope=` — Raqimo Intelligence on any screen
One reusable endpoint. `scope` (default `overview`):

| `scope` | Grounded in | Use on |
|---|---|---|
| `overview` | executive audit | Home |
| `customers` | `top_customers` + `top_debtors` | Customers screen |
| `expenses` | `expenses-by-category` (curr + prior) + burn | Expenses screen |
| `cashflow` | `cash-flow-forecast` + burn + outstanding | Cash-flow / CFO cards |
| `invoices` | `home` KPIs + `receivables-aging` | Invoices screen |

Clients render `headline`/`summary`/`actions` for the active locale. Unknown
scopes fall back to `overview`. Empty screens return `source: "welcome"`.

