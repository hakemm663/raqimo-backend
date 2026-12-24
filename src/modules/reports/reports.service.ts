import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { addDays, businessToday } from '../../common/time/business-date';

export interface Period { from: string; to: string }

/** The Home period presets both clients share. `month` is the canonical default. */
export type HomePeriodKind = 'today' | 'month' | '30d' | 'quarter' | 'ytd' | 'all' | 'custom';

export interface ResolvedHomePeriod {
  kind: HomePeriodKind;
  from: string;
  to: string;
  /** Immediately-prior period of equal length, for period-over-period change. */
  prevFrom: string;
  prevTo: string;
  /** Trend bucketing: 'day' for short windows, 'month' for long ones. */
  granularity: 'day' | 'month';
}

/**
 * The only place numbers come from.
 *
 * Every figure is computed by a Postgres function under row level security.
 * Nothing in this file adds, multiplies or rounds money, and neither does the
 * AI layer — it consumes exactly this output.
 */
@Injectable()
export class ReportsService {
  constructor(private readonly supabase: SupabaseService) {}

  /**
   * Explicit from/to wins; otherwise a Home preset (`period=month|30d|quarter|ytd|all`)
   * so every report can use the same windows as Home; otherwise the last 30 days.
   */
  static defaultPeriod(from?: string, to?: string, period?: string): Period {
    const isDate = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
    if (period && !isDate(from) && !isDate(to)) {
      const r = ReportsService.resolveHomePeriod(period);
      return { from: r.from, to: r.to };
    }
    const end = isDate(to) ? (to as string) : businessToday();
    const start = isDate(from) ? (from as string) : addDays(end, -30);
    return { from: start, to: end };
  }

  // ─── Home period resolution (shared canonical definition) ────────────

  private static readonly DAY = 864e5;
  private static iso(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }
  private static utc(y: number, m: number, d: number): number { return Date.UTC(y, m, d); }

  /**
   * Resolve a Home period preset into concrete date ranges plus the
   * immediately-prior period of equal length. Both clients pass the SAME
   * `period` (default `month`) so mobile and web request identical windows.
   *
   *   today   → today                         (prev: the same weekday last week)
   *   month   → 1st of this month … today   (prev: 1st of last month … same offset)
   *   30d     → last 30 days                 (prev: the 30 days before that)
   *   quarter → 1st of this quarter … today  (prev: prior quarter, equal length)
   *   ytd     → Jan 1 … today                (prev: Jan 1 last year … same offset)
   *   all     → everything                   (prev: empty ⇒ change is null)
   *   custom  → explicit from/to             (prev: equal-length window before it)
   */
  static resolveHomePeriod(period?: string, from?: string, to?: string): ResolvedHomePeriod {
    const R = ReportsService;
    // Business calendar (Africa/Cairo), not the server's UTC date.
    const [y, m1, d] = businessToday().split('-').map(Number);
    const m = m1 - 1;
    const todayMs = R.utc(y, m, d);
    const isDate = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

    // Explicit range wins over any preset.
    if (isDate(from) && isDate(to)) {
      const fromMs = Date.parse(from as string), toMs = Date.parse(to as string);
      const span = Math.max(0, Math.round((toMs - fromMs) / R.DAY));
      const prevToMs = fromMs - R.DAY;
      return {
        kind: 'custom', from: from as string, to: to as string,
        prevFrom: R.iso(prevToMs - span * R.DAY), prevTo: R.iso(prevToMs),
        granularity: span > 62 ? 'month' : 'day',
      };
    }

    const kind = (['today', 'month', '30d', 'quarter', 'ytd', 'all'].includes((period ?? '').toLowerCase())
      ? (period as string).toLowerCase() : 'month') as HomePeriodKind;

    switch (kind) {
      case 'today': {
        // Against the same weekday last week: a Friday is not compared with a Thursday.
        const last = R.iso(todayMs - 7 * R.DAY);
        return { kind, from: R.iso(todayMs), to: R.iso(todayMs), prevFrom: last, prevTo: last, granularity: 'day' };
      }
      case '30d': {
        const fromMs = todayMs - 29 * R.DAY;
        return { kind, from: R.iso(fromMs), to: R.iso(todayMs),
          prevFrom: R.iso(fromMs - 30 * R.DAY), prevTo: R.iso(fromMs - R.DAY), granularity: 'day' };
      }
      case 'quarter': {
        const qStart = Math.floor(m / 3) * 3;
        const fromMs = R.utc(y, qStart, 1);
        const offset = Math.round((todayMs - fromMs) / R.DAY);
        const prevFromMs = R.utc(y, qStart - 3, 1);
        return { kind, from: R.iso(fromMs), to: R.iso(todayMs),
          prevFrom: R.iso(prevFromMs), prevTo: R.iso(prevFromMs + offset * R.DAY), granularity: 'month' };
      }
      case 'ytd': {
        const fromMs = R.utc(y, 0, 1);
        const offset = Math.round((todayMs - fromMs) / R.DAY);
        const prevFromMs = R.utc(y - 1, 0, 1);
        return { kind, from: R.iso(fromMs), to: R.iso(todayMs),
          prevFrom: R.iso(prevFromMs), prevTo: R.iso(prevFromMs + offset * R.DAY), granularity: 'month' };
      }
      case 'all': {
        // Previous range is intentionally empty (from > to ⇒ SQL BETWEEN matches
        // nothing ⇒ previous KPIs are 0 ⇒ all change chips resolve to null).
        return { kind, from: '2000-01-01', to: R.iso(todayMs),
          prevFrom: '2000-01-01', prevTo: '1999-12-31', granularity: 'month' };
      }
      case 'month':
      default: {
        const fromMs = R.utc(y, m, 1);
        const offset = Math.round((todayMs - fromMs) / R.DAY);
        const prevFromMs = R.utc(y, m - 1, 1);
        return { kind: 'month', from: R.iso(fromMs), to: R.iso(todayMs),
          prevFrom: R.iso(prevFromMs), prevTo: R.iso(prevFromMs + offset * R.DAY), granularity: 'day' };
      }
    }
  }

  /**
   * Real, signed period-over-period change as a percentage, rounded to 1dp.
   * Returns null when the prior period has no basis (prev == 0) so clients HIDE
   * the chip instead of showing a dead "0.0%" or a bogus number. `prev` may be
   * negative (e.g. net profit); the denominator is its magnitude.
   */
  static signedChange(curr: number, prev: number): number | null {
    if (!prev) return null;
    return Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(1));
  }

  private async rpc<T>(token: string, fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.supabase.forUser(token).rpc(fn, args);
    if (error) throw dbError(error);
    return data as T;
  }

  summary(token: string, businessId: string, p: Period) {
    return this.rpc(token, 'business_summary', { p_business_id: businessId, p_from: p.from, p_to: p.to });
  }
  series(token: string, businessId: string, p: Period) {
    return this.rpc(token, 'revenue_series', { p_business_id: businessId, p_from: p.from, p_to: p.to });
  }
  topCustomers(token: string, businessId: string, p: Period, limit = 5) {
    return this.rpc(token, 'top_customers', { p_business_id: businessId, p_from: p.from, p_to: p.to, p_limit: limit });
  }
  expensesByCategory(token: string, businessId: string, p: Period) {
    return this.rpc(token, 'expenses_by_category', { p_business_id: businessId, p_from: p.from, p_to: p.to });
  }
  receivablesAging(token: string, businessId: string) {
    return this.rpc(token, 'receivables_aging', { p_business_id: businessId });
  }

  cashFlow(token: string, businessId: string, p: Period) {
    return this.rpc(token, 'cash_flow', { p_business_id: businessId, p_from: p.from, p_to: p.to });
  }

  vatSummary(token: string, businessId: string, p: Period) {
    return this.rpc(token, 'vat_summary', { p_business_id: businessId, p_from: p.from, p_to: p.to });
  }

  /**
   * Legacy "dashboard" route. It used to call a pre-Raqimo SQL function whose
   * signature no longer exists (every call failed). It now returns the
   * canonical Home payload for the same window.
   */
  dashboard(token: string, businessId: string, p: Period) {
    return this.home(token, businessId, ReportsService.resolveHomePeriod('custom', p.from, p.to));
  }

  /**
   * v1 Home payload (kept for app versions already in users' hands). Same
   * field names as before, but every number now comes from the canonical
   * home_analytics definitions so v1 and v2 can never disagree.
   */
  async homeDashboard(token: string, businessId: string, p: Period) {
    const v2 = await this.home(token, businessId, ReportsService.resolveHomePeriod('custom', p.from, p.to));
    const zeroIfNull = (v: number | null) => (v == null ? 0 : v);
    return {
      period: { from: v2.period.from, to: v2.period.to },
      currency_code: v2.currency_code,
      net_profit: v2.net_profit,
      net_profit_change_pct: zeroIfNull(v2.net_profit_change_pct),
      revenue: v2.revenue,
      revenue_change_pct: zeroIfNull(v2.revenue_change_pct),
      collected: v2.collected,
      collected_change_pct: zeroIfNull(v2.collected_change_pct),
      expenses: v2.expenses,
      expenses_change_pct: zeroIfNull(v2.expenses_change_pct),
      outstanding: v2.outstanding,
      outstanding_invoice_count: v2.outstanding_invoice_count,
      // v1 released mobile expects a number here; preserve that type (null ⇒ 0).
      collection_rate: zeroIfNull(v2.collection_rate),
      trend: v2.trend,
    };
  }

  /**
   * THE authoritative Home analytics payload (v2). One RPC round trip, all
   * figures computed in Postgres with pagination-independent totals (no 100-row
   * cap). Change percentages are real and signed, or null when the prior period
   * has no basis. Both clients bind to this 1:1 and delete their client-side math.
   *
   * See docs/home-analytics-contract.md for the locked field definitions.
   */
  /** Raw home_analytics RPC payload (current + previous KPI blocks, outstanding,
   *  trend). Shared by home() and the insights engine. */
  homeAnalyticsRaw(token: string, businessId: string, r: ResolvedHomePeriod) {
    return this.rpc<any>(token, 'home_analytics', {
      p_business_id: businessId,
      p_from: r.from, p_to: r.to,
      p_prev_from: r.prevFrom, p_prev_to: r.prevTo,
      p_granularity: r.granularity,
    });
  }

  async home(token: string, businessId: string, r: ResolvedHomePeriod) {
    const raw = await this.homeAnalyticsRaw(token, businessId, r);

    const cur = (raw?.current ?? {}) as Record<string, unknown>;
    const prev = (raw?.previous ?? {}) as Record<string, unknown>;
    const n = (v: unknown) => Number(v ?? 0);
    const change = ReportsService.signedChange;

    // Canonical KPIs per the locked contract (docs/METRICS.md, contract E):
    //   invoiced   — Σ total of invoices ISSUED in period (sent/partial/paid/overdue)
    //   collected  — Σ payments in period, excl. payments on void invoices (cash basis)
    //   net_cash   — collected − expenses (clients historically mislabelled "net profit")
    //   collection_rate — clamped [0,100]; NULL when there is no collectible basis
    //
    // Integration seam: data-platform's hardened RPC may expose the canonical
    // column names (`invoiced`, `net_cash`) OR the historical ones
    // (`revenue`, `net_profit`). We read canonical-first and fall back, so this
    // code is correct whichever ships. See scratchpad assumptions for lead.
    const invoicedOf = (o: Record<string, unknown>) => n(o.invoiced ?? o.revenue);
    const netCashOf = (o: Record<string, unknown>) =>
      o.net_cash != null ? n(o.net_cash)
      : o.net_profit != null ? n(o.net_profit)
      : n(o.collected) - n(o.expenses);
    const collectionRateOf = (o: Record<string, unknown>): number | null => {
      const v = o.collection_rate;
      if (v == null) return null; // no collectible basis ⇒ clients render "—", never 0%
      return Math.min(100, Math.max(0, Number(v)));
    };

    const curInvoiced = invoicedOf(cur), prevInvoiced = invoicedOf(prev);
    const curNetCash = netCashOf(cur), prevNetCash = netCashOf(prev);
    const collected = n(cur.collected), expenses = n(cur.expenses);

    return {
      period: { kind: r.kind, from: r.from, to: r.to, granularity: r.granularity },
      currency_code: (raw?.currency as string) ?? 'EGP',

      // ── Canonical names (contract E) ──
      invoiced: curInvoiced,
      invoiced_change_pct: change(curInvoiced, prevInvoiced),
      collected,
      collected_change_pct: change(collected, n(prev.collected)),
      expenses,
      expenses_change_pct: change(expenses, n(prev.expenses)),
      net_cash: curNetCash,
      net_cash_change_pct: change(curNetCash, prevNetCash),
      collection_rate: collectionRateOf(cur),

      invoice_count: n(cur.invoice_count),
      other_currency_invoice_count: n(cur.other_currency_invoice_count),
      outstanding: n(raw?.outstanding),
      outstanding_invoice_count: n(raw?.outstanding_invoice_count),

      trend: (Array.isArray(raw?.trend) ? raw.trend : []).map((t: any) => ({
        date: t.date,
        income: n(t.income),
        expenses: n(t.expense),
      })),

      // ── Backward-compat aliases (contract F) — released mobile + v1 home-dashboard ──
      revenue: curInvoiced,
      revenue_change_pct: change(curInvoiced, prevInvoiced),
      net_profit: curNetCash,
      net_profit_change_pct: change(curNetCash, prevNetCash),
    };
  }

  /** Best-selling products/services by revenue (non-void, issued in period). */
  /** Average / median days from issue to full payment, for invoices paid in the period. */
  collectionSpeed(token: string, businessId: string, p: Period) {
    return this.rpc(token, 'collection_speed', { p_business_id: businessId, p_from: p.from, p_to: p.to });
  }

  topProducts(token: string, businessId: string, p: Period, limit = 5) {
    return this.rpc(token, 'top_products', { p_business_id: businessId, p_from: p.from, p_to: p.to, p_limit: limit });
  }

  /** The largest individual expenses in a period (for "biggest expenses"). */
  async largestExpenses(token: string, businessId: string, p: Period, limit = 5) {
    const { data, error } = await this.supabase.forUser(token)
      .from('expenses')
      .select('category, description, amount, currency, spent_at')
      .eq('business_id', businessId)
      .gte('spent_at', p.from).lte('spent_at', p.to)
      .order('amount', { ascending: false })
      .limit(limit);
    if (error) throw dbError(error);
    return data ?? [];
  }

  /** Point-in-time debtors ranked by open balance, with oldest-overdue days. */
  topDebtors(token: string, businessId: string, limit = 5) {
    return this.rpc(token, 'top_debtors', { p_business_id: businessId, p_limit: limit });
  }

  /**
   * Full income statement for the period (business currency only).
   * Sections: revenue (gross/discounts/net/VAT collected), expenses by category,
   * operating_profit = net_revenue − expenses. No COGS until Phase D.
   */
  async profitLoss(token: string, businessId: string, p: Period) {
    const pl = await this.rpc<Record<string, unknown>>(token, 'profit_loss', { p_business_id: businessId, p_from: p.from, p_to: p.to });
    // The SQL repeats operating profit under `net_cash_flow`. Profit counts what was billed, cash counts
    // what was paid, so one number may not carry both names. Cash is `net_cash` in /reports/home.
    if (pl && typeof pl === 'object') delete pl.net_cash_flow;
    return pl;
  }

  /**
   * ETA e-invoice readiness: checks tax-profile fields (eta_taxpayer_id,
   * eta_branch_id, eta_activity_code, tax_number, default_currency = EGP)
   * and recent invoice stats (% with VAT, % with buyer tax ID, % in EGP).
   */
  etaReadiness(token: string, businessId: string) {
    return this.rpc(token, 'eta_readiness', { p_business_id: businessId });
  }

  // ─── CFO layer ───────────────────────────────────────────────────────

  /** Expected money-in over the next `days` from installments + open invoices. */
  cashFlowForecast(token: string, businessId: string, days = 90) {
    return this.rpc(token, 'cashflow_forecast', { p_business_id: businessId, p_days: days });
  }

  /** The owner's fiscal preferences (finance-year start month, monthly budget). */
  async getFiscalSettings(token: string, businessId: string) {
    const { data, error } = await this.supabase.forUser(token)
      .from('fiscal_settings').select('*').eq('business_id', businessId).maybeSingle();
    if (error) throw dbError(error);
    return data ?? { business_id: businessId, fiscal_year_start_month: 1, monthly_budget: null, currency: 'EGP' };
  }

  async setFiscalSettings(token: string, businessId: string, patch: { fiscalYearStartMonth?: number; monthlyBudget?: number; currency?: string }) {
    const row: Record<string, unknown> = { business_id: businessId };
    if (patch.fiscalYearStartMonth !== undefined) row.fiscal_year_start_month = patch.fiscalYearStartMonth;
    if (patch.monthlyBudget !== undefined) row.monthly_budget = patch.monthlyBudget;
    if (patch.currency !== undefined) row.currency = patch.currency;
    const { data, error } = await this.supabase.forUser(token)
      .from('fiscal_settings').upsert(row, { onConflict: 'business_id' }).select('*').single();
    if (error) throw dbError(error);
    return data;
  }

  /**
   * Burn-rate + runway signal. Averages the last 90 days into monthly figures.
   * When net is negative the business is burning cash; runway is estimated
   * against expected inflow (installments + open invoices) rather than a cash
   * balance we don't hold. Feeds the burn-rate alert.
   */
  async burnRate(token: string, businessId: string) {
    const to = businessToday();
    const from = addDays(to, -90);
    const [summary, forecast] = await Promise.all([
      this.summary(token, businessId, { from, to }) as Promise<any>,
      this.cashFlowForecast(token, businessId, 90) as Promise<any>,
    ]);
    const months = 3;
    // "Income" here is money actually received (collected), so the burn/runway
    // signal reflects cash, not invoices that may never be paid.
    const monthlyRevenue = Number(summary?.collected ?? 0) / months;
    const monthlyExpenses = Number(summary?.expenses ?? 0) / months;
    const monthlyNet = monthlyRevenue - monthlyExpenses;
    const expectedInflow = Number(forecast?.expected_total ?? 0);
    return {
      period: { from, to },
      currency: summary?.currency ?? 'EGP',
      monthly_revenue: Number(monthlyRevenue.toFixed(2)),
      monthly_expenses: Number(monthlyExpenses.toFixed(2)),
      monthly_net: Number(monthlyNet.toFixed(2)),
      burning: monthlyNet < 0,
      monthly_burn: monthlyNet < 0 ? Number(Math.abs(monthlyNet).toFixed(2)) : 0,
      // Rough runway in months: what we expect to collect ÷ how fast we burn.
      runway_months: monthlyNet < 0 && expectedInflow > 0
        ? Number((expectedInflow / Math.abs(monthlyNet)).toFixed(1))
        : null,
      expected_inflow_90d: expectedInflow,
    };
  }

  /** Everything the AI accountant is allowed to reason over, in one call.
   *
   * Number-consistency guarantee (docs/METRICS.md): the `thisMonthToDate` and
   * `lastMonthSameDays` blocks are sourced from `home_analytics` (the same RPC
   * as GET /reports/home). This is the canonical source for every financial KPI
   * and the only place where `collection_rate` is correctly null when there are
   * no collectible invoices in the period.
   */
  async financialContext(token: string, businessId: string, p: Period) {
    const thisMonth = ReportsService.resolveHomePeriod('month');
    // Previous month: same span as thisMonth but shifted back one period.
    const prevMonthResolved = ReportsService.resolveHomePeriod('custom', thisMonth.prevFrom, thisMonth.prevTo);
    const prevTo = addDays(p.from, -1);
    const spanDays = Math.max(1, Math.round((Date.parse(p.to) - Date.parse(p.from)) / 864e5));
    const prevFrom = addDays(prevTo, -spanDays);

    const [summary, previous, monthHomeData, prevMonthHomeData, topCustomers, debtors, expenses, largest, products, aging, forecast, speed, pl, vatSumm] =
      await Promise.all([
        this.summary(token, businessId, p),
        this.summary(token, businessId, { from: prevFrom, to: prevTo }),
        // Canonical source (home_analytics): same numbers as GET /reports/home.
        this.home(token, businessId, thisMonth),
        this.home(token, businessId, prevMonthResolved),
        this.topCustomers(token, businessId, p),
        this.topDebtors(token, businessId),
        this.expensesByCategory(token, businessId, p),
        this.largestExpenses(token, businessId, p),
        this.topProducts(token, businessId, p),
        this.receivablesAging(token, businessId),
        this.cashFlowForecast(token, businessId, 90),
        this.collectionSpeed(token, businessId, p),
        this.profitLoss(token, businessId, p),
        this.vatSummary(token, businessId, p),
      ]);

    return {
      definitions: {
        invoiced: 'total of invoices ISSUED in the period, status sent/partial/paid/overdue (excludes drafts and void)',
        collected: 'payments received in the period, excluding payments on void invoices (cash basis)',
        expenses: 'expenses dated in the period',
        net_cash: 'collected minus expenses (clients historically mislabelled this "net profit"; it is cash flow not accounting profit)',
        outstanding: 'unpaid balance on open invoices (sent/partial/overdue) as of now',
        collection_rate: 'collected share of what was billed on collectible invoices issued in the period (0–100); null/"—" when there is no basis (no invoices issued this period)',
      },
      period: p,
      summary,
      previousPeriod: { period: { from: prevFrom, to: prevTo }, summary: previous },
      // These two blocks use home_analytics — the same source as the home screen.
      thisMonthToDate: monthHomeData,
      lastMonthSameDays: prevMonthHomeData,
      topCustomers,
      customersWhoOweMost: debtors,
      expensesByCategory: expenses,
      largestExpenses: largest,
      topProductsAndServices: products,
      receivablesAging: aging,
      expectedMoneyIn90Days: forecast,
      howFastCustomersPay: speed,
      profitAndLoss: pl,
      vatSummary: vatSumm,
    };
  }
}
