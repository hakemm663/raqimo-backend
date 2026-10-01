# Raqimo Metrics Contract (رقيمو) — Canonical KPI Definitions

**Status:** AUTHORITATIVE. This document is the single source of truth for every
headline financial number Raqimo shows. It supersedes the figure definitions in
`docs/HOME_ANALYTICS_CONTRACT.md` (v2) wherever the two differ — see
[§7 Migration from v2](#7-migration-from-v2).

**Binding scope.** The SQL in `supabase/migrations/**` (data-platform) and the
API in `src/modules/**` (domain-api) MUST compute these KPIs exactly as defined
here. `GET /reports/home`, `GET /reports/summary`, the AI audit/analyze layer
(`/ai/*`), and the insights engine (`/ai/insights`) MUST return **identical**
values for the same business + period. If a client sees two different numbers for
the "same" thing, that is a contract violation, not a display choice.

Every figure is money in the business's own `currency_code` (minor-unit-aware at
the DB layer; the API returns major-unit decimals).

---

## 0. Universal rules (apply to every KPI)

1. **Period.** The default period is the **current calendar month** in the
   **business timezone**, compared against the **immediately preceding window of
   equal length** (last calendar month). Presets: `month` (default), `30d`,
   `quarter`, `ytd`, `all`. A `from`/`to` pair overrides the preset (`custom`).
   For `all`, the prior window is empty by definition → every `*_change` is
   `null`.
2. **Timezone.** All date bucketing (what "in the period" means, which day a
   payment or invoice falls in) uses the **business timezone**, never UTC and
   never the caller's device tz. Two users in different timezones viewing the
   same business see the same numbers.
3. **Anchor date differs per metric** and this is the crux of the whole contract:
   - `invoiced` is anchored on the invoice's **issue date**.
   - `collected` is anchored on the payment's **paid-at date** (cash basis).
   - `expenses` is anchored on the expense's **spent-at date**.
   Because the three anchors are independent, a period can legitimately have
   `invoiced = 0` while `collected > 0` (payments arriving for invoices issued in
   an earlier period). This is correct, not a bug — see [§6](#6-the-contradiction-case-worked-end-to-end).
4. **Void exclusion is global.** A `void` invoice is invisible to every KPI:
   its total never counts toward `invoiced`/`outstanding`, and **payments
   recorded against a void invoice never count toward `collected`**. `draft` is
   excluded from `invoiced`/`collected`/`outstanding`/`collection_rate` but DOES
   NOT invalidate its payments (drafts should not have payments in practice).
5. **Null vs zero.** A ratio or change with **no valid basis is `null`, never
   `0`.** Clients MUST render `null` as an em dash `"—"` (or hide the chip) and
   MUST NOT render it as `0%`. `0%` is a real, computed value (basis existed, rate
   was zero); `—` means "not enough data to say". Conflating them is the single
   most common client bug this contract exists to kill.
6. **Computed in Postgres.** These figures are produced by SQL (triggers / views
   / RPC), never summed in TypeScript or on a client. The API is a pass-through.

---

## 1. `invoiced`

**Plain meaning:** the value of business you *wrote up* this period.

**Formula**

```
invoiced = Σ invoice.total
           WHERE invoice.issue_date ∈ [period.from, period.to]   (business tz)
             AND invoice.status ∈ (sent, partial, paid, overdue)
```

**Inclusions / exclusions**

| Rule | Reason |
|---|---|
| Anchored on `issue_date` | It measures issuance, not collection. |
| Status ∈ `sent, partial, paid, overdue` | These are real, collectible invoices. |
| **Excludes `draft`** | A draft is not yet a claim on anyone. |
| **Excludes `void`** | Cancelled; never happened for accounting. |
| Uses `total` (incl. VAT, net of discount) | The full amount billed. |

**Null semantics:** none. `invoiced` is a sum; with no matching invoices it is
`0` (a true zero — nothing was issued).

**Client label:** "Invoiced" / "فواتير صادرة". (Older clients called this
"Revenue" — it is the same anchor+exclusion set **once draft is removed**; see
[§7](#7-migration-from-v2).)

---

## 2. `collected`  *(cash basis)*

**Plain meaning:** the money that actually *landed* this period.

**Formula**

```
collected = Σ payment.amount
            WHERE payment.paid_at ∈ [period.from, period.to]   (business tz)
              AND payment.invoice_id's invoice.status ≠ void
```

**Inclusions / exclusions**

| Rule | Reason |
|---|---|
| Anchored on `paid_at` | Cash basis — when the cash arrived. |
| Sums **payments**, not invoice totals | A partial payment counts for exactly what was paid. |
| **Excludes payments on `void` invoices** | A void invoice's receipts are not revenue (see the live-data cleanup in AUDIT §1 defect 6). |
| Includes standalone payments not tied to one invoice, if the product allows them | They are still cash in. |

**Null semantics:** none. No payments in period → `0` (true zero).

**Client label:** "Collected" / "محصّل".

> **This is a cash-basis definition.** It replaces the earlier *paid-invoice-total*
> basis (where `collected` was Σ `total` of invoices that happened to be fully
> paid and issued in-period). Cash basis is what a business owner means by "how
> much did I collect this month", and it is what the hardening migration computes.

---

## 3. `expenses`

**Plain meaning:** money that went out this period.

**Formula**

```
expenses = Σ expense.amount
           WHERE expense.spent_at ∈ [period.from, period.to]   (business tz)
```

**Null semantics:** none → `0` when there are no expenses.

**Client label:** "Expenses" / "مصروفات".

---

## 4. `net_cash`  *(clients historically mislabel this "Net profit")*

**Plain meaning:** cash in minus cash out this period. **Not** accounting profit.

**Formula**

```
net_cash = collected − expenses
```

- Can be **negative** (spent more cash than collected) — that is a valid, meaningful value, not an error.
- It is a cash-flow figure, **not** profit: it ignores accrued-but-uncollected revenue and non-cash items. The API field is `net_cash`; `net_profit` is retained as a **deprecated alias** carrying the same value for backward compatibility (see [§7](#7-migration-from-v2)).

**Null semantics:** none (it is a difference of two true-zero-able sums).

**Client label:** "Net cash" / "صافي النقد". Clients that show "Net profit" / "صافي الربح" are displaying `net_cash` under a wrong label; the canonical copy is "Net cash" / "المتبقي معك" ("money you kept").

---

## 5. `outstanding`

**Plain meaning:** how much the business is still owed, **as of the end of the
period** (point-in-time, not a flow).

**Formula**

```
outstanding = Σ (invoice.total − invoice.amount_paid)
              WHERE invoice.status ∈ (sent, partial, overdue)      (non-void)
                AND invoice.issue_date ≤ period.to                 (as of period end)
```

| Rule | Reason |
|---|---|
| `total − amount_paid` per invoice | The remaining balance, not the full total. |
| Status ∈ `sent, partial, overdue` | Open claims. `paid` has nothing left; `draft`/`void` are not claims. |
| **Point-in-time "as of period end"**, not period-scoped | It is a snapshot of the receivables ledger, not a sum of this-period activity. |

`outstanding_invoice_count` = count of those open invoices.

**Null semantics:** none → `0` when nothing is owed.

**Client label:** "Outstanding" / "مستحقات".

---

## 6-pre. `collection_rate`

**Plain meaning:** of what you billed this period, how much have you collected on
it — a 0–100% quality-of-collection score.

**Formula**

```
numerator   = Σ min(invoice.amount_paid, invoice.total)
denominator = Σ invoice.total
              over "collectible issued-in-period" invoices:
                invoice.issue_date ∈ [period.from, period.to]   (business tz)
                invoice.status ∈ (sent, partial, paid, overdue)   (non-void, non-draft)

collection_rate = clamp( round( numerator / denominator × 100 ), 0, 100 )
                  when denominator > 0
                = NULL  when denominator = 0
```

**Critical rules**

| Rule | Reason |
|---|---|
| `min(amount_paid, total)` in the numerator | Over-payment or a stray credit can push `amount_paid > total`; without the clamp the ratio exceeds 100% (this is the root of the **"828% / paid" bug** — old prod SQL lacked the clamp). |
| `clamp(…, 0, 100)` on the result | Belt-and-braces: the rate is a percentage and can never be < 0 or > 100. |
| Numerator and denominator both over **the same issued-in-period, collectible set** | The rate is "how well did I collect *what I billed this period*", so both sides are anchored on `issue_date` and use the same invoice set. It is **not** `collected / invoiced` (those have different anchors — mixing them is the defect-3 definitional bug). |
| **`NULL` when `denominator = 0`** | No invoices were issued this period → there is nothing to have a collection rate *of*. Render `"—"`, never `0%`. |

**Client label:** "Collection rate" / "نسبة التحصيل". Render `null` → `"—"`.

---

## 6. `*_change`  (period-over-period deltas)

Every flow KPI (`invoiced`, `collected`, `expenses`, `net_cash`) carries a signed
change vs the prior equal-length window.

**Formula**

```
X_change = (X_current − X_previous) / X_previous      when X_previous ≠ 0
         = NULL                                        when X_previous = 0  (or no prior basis, e.g. period=all)
```

- Returned as a signed ratio (the API may express it as a fraction or a `*_change_pct` percentage; whichever the endpoint documents — the **null rule is identical**).
- **`NULL` when the prior period is zero / has no basis.** Clients render `null` as `"—"` or hide the change chip. They MUST NOT show `0%` / `+0.0%` for "no prior data". (This killed the dead "− 0.0%" chip on Home.)
- A real `0` change (prior non-zero, current equal) is a legitimate `0`, distinct from `null`.

---

## 6. The contradiction case (worked end-to-end)

This is the scenario that exposed defect #3. A business issues **no new invoices**
this month but **receives payments** on invoices from a prior month, and books no
expenses.

**Raw data for the current period (business tz):**

| Fact | Value |
|---|---|
| Invoices with `issue_date` in this period | **none** |
| Payments with `paid_at` in this period (all on non-void invoices from prior months) | **4,560** total |
| Expenses with `spent_at` in this period | **0** |
| Open invoices as of period end (prior-month `sent`/`partial`/`overdue`) | some balance, say `12,000` across 3 invoices |

**Canonical KPI results:**

| KPI | Value | Why |
|---|---|---|
| `invoiced` | **0** | No invoices issued in-period (true zero, not null). |
| `collected` | **4,560** | Payments landed in-period, cash basis, none on void invoices. |
| `expenses` | **0** | No spending in-period. |
| `net_cash` | **4,560** | `collected − expenses = 4,560 − 0`. |
| `collection_rate` | **NULL → "—"** | Denominator (Σ total of invoices *issued in-period*) = 0 → undefined, render em dash. **Never `0%`.** |
| `outstanding` | **12,000** | Point-in-time snapshot of open balances as of period end — unaffected by the zero issuance. |
| `outstanding_invoice_count` | **3** | |
| `invoiced_change` | depends on prior `invoiced`; if prior was non-zero → `-100%`; if prior also 0 → **NULL** | |
| `collected_change` | `(4,560 − prev)/prev`, or **NULL** if prev = 0 | |

**The three wrong behaviours this case must NOT produce:**

1. `invoiced` reported as `4,560` (leaking collected into invoiced — different anchors).
2. `collection_rate` shown as `0%` instead of `"—"` (null-vs-zero conflation).
3. `net_cash` labelled "Net profit" and read as profit (it is cash flow).

The correct one-liner for the owner: *"You didn't bill anything new this month,
but 4,560 came in from earlier invoices. You still have 12,000 outstanding."*

---

## 7. Migration from v2 (`HOME_ANALYTICS_CONTRACT.md`)

The v2 Home contract shipped with figure definitions that this document revises.
Both clients and the SQL must converge here. Summary of what changed:

| v2 field / rule | Canonical (this doc) | Change |
|---|---|---|
| `revenue` = Σ total non-void **incl. draft** | **`invoiced`** = Σ total, status ∈ `(sent,partial,paid,overdue)`, **excl. draft** | Rename + exclude draft. |
| `collected` = Σ `total` of **paid invoices issued in-period** (paid-invoice basis) | `collected` = Σ **payment.amount** by `paid_at`, excl. void (**cash basis**) | Basis change. |
| `net_profit` = `collected − expenses` | **`net_cash`** = `collected − expenses` | Rename; `net_profit` kept as a **deprecated alias** (same value) for backward compat. |
| `collection_rate` = `clamp(collected / revenue × 100, 0, 100)` | `collection_rate` = `clamp(Σ min(amount_paid,total) / Σ total × 100, 0, 100)` over collectible issued-in-period, **NULL when denominator = 0** | Formula + explicit null. |
| `*_change_pct` null when `prev == 0` | unchanged (`*_change` null when `prev == 0`/no basis) | Confirmed. |
| `outstanding` point-in-time over `sent/partial/overdue` | unchanged | Confirmed. |

**Backward compatibility:** `GET /reports/home-dashboard` (v1) keeps its existing
response shape and field names. The canonical semantics are served on
`GET /reports/home` and `GET /reports/summary`; the v1 endpoint's numbers are
reconciled to the same underlying figures but its JSON keys are frozen.

---

## 8. Consumer checklist (for client + API reviewers)

- [ ] `invoiced` excludes `draft` and `void`; anchored on `issue_date`.
- [ ] `collected` is Σ payments by `paid_at`, excludes payments on void invoices (cash basis).
- [ ] `net_cash` labelled "Net cash" (not "Net profit"); may be negative.
- [ ] `collection_rate` renders `"—"` for `null`, never `0%`; never exceeds 100%.
- [ ] every `*_change` renders `"—"` / hidden chip for `null`, never `+0.0%`.
- [ ] `outstanding` is point-in-time as-of-period-end, not period-scoped.
- [ ] `/reports/home`, `/reports/summary`, `/ai/*`, `/ai/insights` all agree for the same business+period.
- [ ] all bucketing uses the business timezone.
</content>
