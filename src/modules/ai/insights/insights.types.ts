/**
 * Types for the CFO insights engine.
 *
 * The engine is a PURE function over a plain snapshot of the business's real
 * data. It has no I/O and no dependency on Nest or Supabase, so every generator
 * and the ranking are unit-testable with fixtures. `InsightsService` gathers the
 * snapshot (server-side, RLS-scoped) and hands it here; the SAME engine feeds the
 * Home "smart tips" card AND future push notifications.
 */

/** A bilingual string. Human-facing copy is always EN + AR. */
export interface Bilingual {
  en: string;
  ar: string;
}

/** What tapping an insight does on the client. */
export type InsightActionType =
  | 'invoice'    // open invoices list / a specific invoice
  | 'customer'   // open a customer (chase / nudge)
  | 'expense'    // review spending
  | 'reminder'   // send a payment reminder
  | 'profile'    // complete a setup step
  | 'none';      // informational, no navigation

export interface InsightAction {
  type: InsightActionType;
  /** Optional target id (customer id, invoice id, or a profile field key). */
  target_id?: string;
}

/** Coarse urgency, for colour/sound. Mirrors the existing alert severities. */
export type InsightSeverity = 'high' | 'medium' | 'low';
/** Finer tone the designer maps to colour. Calm → pressing. */
export type InsightTone = 'positive' | 'info' | 'warning' | 'urgent';

/** One ranked, plain-language, bilingual insight. */
export interface Insight {
  /** Stable catalogue id, e.g. "overdue_invoices". Not unique per business. */
  id: string;
  severity: InsightSeverity;
  tone: InsightTone;
  title: Bilingual;
  body: Bilingual;
  action: InsightAction;
  /** The headline number behind the insight, for clients that reformat it. */
  metric: { key: string; value: number; currency: string };
}

// ─── Snapshot the engine reasons over ──────────────────────────────────────

export interface KpiBlock {
  revenue: number;
  collected: number;
  expenses: number;
  net_profit: number;
  collection_rate: number;
}

export interface DebtorSnapshot {
  customer_id: string;
  name: string;
  outstanding: number;
  oldest_overdue_days: number;
  overdue_count: number;
}

export interface AgingBucketSnapshot {
  bucket: string;         // no_due_date | not_due | 1_30 | 31_60 | 61_90 | 90_plus
  amount: number;
  invoice_count: number;
}

export interface CategorySpendSnapshot {
  category: string;
  amount: number;
}

export interface ForecastSnapshot {
  expected_total: number;
  overdue_amount: number;
}

export interface BurnSnapshot {
  burning: boolean;
  monthly_burn: number;
  runway_months: number | null;
}

export interface SetupSnapshot {
  percent: number;
  missing: Array<{ key: string; labelEn: string; labelAr: string }>;
}

/** Everything the engine needs, all optional so partial data still yields tips. */
export interface InsightsSnapshot {
  currency: string;
  /** Reference date (YYYY-MM-DD). Injected so tests are deterministic. */
  today: string;
  current?: KpiBlock;
  previous?: KpiBlock;
  debtors?: DebtorSnapshot[];
  aging?: AgingBucketSnapshot[];
  expensesByCategory?: CategorySpendSnapshot[];
  prevExpensesByCategory?: CategorySpendSnapshot[];
  forecast?: ForecastSnapshot;
  burn?: BurnSnapshot;
  setup?: SetupSnapshot;
}

export interface InsightsOptions {
  /** Max insights to return (default 3). The rest are dropped after ranking. */
  limit?: number;
}
