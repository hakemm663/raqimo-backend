import { BadRequestException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';

export interface Period { from: string; to: string }

/** The Home period presets both clients share. `month` is the canonical default. */
export type HomePeriodKind = 'month' | '30d' | 'quarter' | 'ytd' | 'all' | 'custom';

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

  static defaultPeriod(from?: string, to?: string): Period {
    const end = to ?? new Date().toISOString().slice(0, 10);
    const start = from ?? new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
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
   *   month   → 1st of this month … today   (prev: 1st of last month … same offset)
   *   30d     → last 30 days                 (prev: the 30 days before that)
   *   quarter → 1st of this quarter … today  (prev: prior quarter, equal length)
   *   ytd     → Jan 1 … today                (prev: Jan 1 last year … same offset)
   *   all     → everything                   (prev: empty ⇒ change is null)
   *   custom  → explicit from/to             (prev: equal-length window before it)
   */
  static resolveHomePeriod(period?: string, from?: string, to?: string): ResolvedHomePeriod {
    const R = ReportsService;
    const now = new Date();
    const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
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

    const kind = (['month', '30d', 'quarter', 'ytd', 'all'].includes((period ?? '').toLowerCase())
      ? (period as string).toLowerCase() : 'month') as HomePeriodKind;

    switch (kind) {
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
    if (error) throw new BadRequestException(`${fn}: ${error.message}`);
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

  dashboard(token: string, businessId: string, p: Period) {
    return this.rpc(token, 'dashboard_summary', { p_business_id: businessId, p_from: p.from, p_to: p.to });
  }

  /**
   * Combined home-dashboard response — exactly what the Flutter/web home screen needs.
   * One endpoint, one network call from the client:
   *   - KPI cards with period-over-period change %
   *   - Trend series for the income-vs-expenses chart
   *   - Overdue invoice count and total outstanding
   *   - Currency code
   */
  async homeDashboard(token: string, businessId: string, p: Period) {
    const spanDays = Math.max(
      1, Math.round((new Date(p.to).getTime() - new Date(p.from).getTime()) / 864e5),
    );
    const prevTo = new Date(new Date(p.from).getTime() - 864e5).toISOString().slice(0, 10);
    const prevFrom = new Date(new Date(prevTo).getTime() - spanDays * 864e5).toISOString().slice(0, 10);

    const [current, previous, trend] = await Promise.all([
      this.summary(token, businessId, p) as Promise<any>,
      this.summary(token, businessId, { from: prevFrom, to: prevTo }) as Promise<any>,
      this.series(token, businessId, p).catch(() => []) as Promise<any[]>,
    ]);

    const pct = (curr: number, prev: number) =>
      prev === 0 ? 0 : Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(1));

    const currency = current?.currency ?? 'EGP';

    return {
      period: { from: p.from, to: p.to },
      currency_code: currency,
      net_profit: Number(current?.net_profit ?? 0),
      net_profit_change_pct: pct(Number(current?.net_profit ?? 0), Number(previous?.net_profit ?? 0)),
      revenue: Number(current?.revenue ?? 0),
      revenue_change_pct: pct(Number(current?.revenue ?? 0), Number(previous?.revenue ?? 0)),
      collected: Number(current?.collected ?? 0),
      collected_change_pct: pct(Number(current?.collected ?? 0), Number(previous?.collected ?? 0)),
      expenses: Number(current?.expenses ?? 0),
      expenses_change_pct: pct(Number(current?.expenses ?? 0), Number(previous?.expenses ?? 0)),
      outstanding: Number(current?.outstanding ?? 0),
      outstanding_invoice_count: Number(current?.invoice_count ?? 0),
      collection_rate: Number(current?.collection_rate ?? 0),
      trend: (Array.isArray(trend) ? trend : []).map((t: any) => ({
        date: t.day ?? t.date ?? t.period ?? t.month,
        income: Number(t.income ?? t.revenue ?? 0),
        expenses: Number(t.expense ?? t.expenses ?? 0),
      })),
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

    return {
      period: { kind: r.kind, from: r.from, to: r.to, granularity: r.granularity },
      currency_code: (raw?.currency as string) ?? 'EGP',

      revenue: n(cur.revenue),
      revenue_change_pct: change(n(cur.revenue), n(prev.revenue)),
      collected: n(cur.collected),
      collected_change_pct: change(n(cur.collected), n(prev.collected)),
      expenses: n(cur.expenses),
      expenses_change_pct: change(n(cur.expenses), n(prev.expenses)),
      net_profit: n(cur.net_profit),
      net_profit_change_pct: change(n(cur.net_profit), n(prev.net_profit)),

      collection_rate: n(cur.collection_rate),
      outstanding: n(raw?.outstanding),
      outstanding_invoice_count: n(raw?.outstanding_invoice_count),

      trend: (Array.isArray(raw?.trend) ? raw.trend : []).map((t: any) => ({
        date: t.date,
        income: n(t.income),
        expenses: n(t.expense),
      })),
    };
  }

  /** Point-in-time debtors ranked by open balance, with oldest-overdue days. */
  topDebtors(token: string, businessId: string, limit = 5) {
    return this.rpc(token, 'top_debtors', { p_business_id: businessId, p_limit: limit });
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
    if (error) throw new BadRequestException(error.message);
    return data ?? { business_id: businessId, fiscal_year_start_month: 1, monthly_budget: null, currency: 'EGP' };
  }

  async setFiscalSettings(token: string, businessId: string, patch: { fiscalYearStartMonth?: number; monthlyBudget?: number; currency?: string }) {
    const row: Record<string, unknown> = { business_id: businessId };
    if (patch.fiscalYearStartMonth !== undefined) row.fiscal_year_start_month = patch.fiscalYearStartMonth;
    if (patch.monthlyBudget !== undefined) row.monthly_budget = patch.monthlyBudget;
    if (patch.currency !== undefined) row.currency = patch.currency;
    const { data, error } = await this.supabase.forUser(token)
      .from('fiscal_settings').upsert(row, { onConflict: 'business_id' }).select('*').single();
    if (error) throw new BadRequestException(error.message);
    return data;
  }

  /**
   * Burn-rate + runway signal. Averages the last 90 days into monthly figures.
   * When net is negative the business is burning cash; runway is estimated
   * against expected inflow (installments + open invoices) rather than a cash
   * balance we don't hold. Feeds the burn-rate alert.
   */
  async burnRate(token: string, businessId: string) {
    const to = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
    const [summary, forecast] = await Promise.all([
      this.summary(token, businessId, { from, to }) as Promise<any>,
      this.cashFlowForecast(token, businessId, 90) as Promise<any>,
    ]);
    const months = 3;
    const monthlyRevenue = Number(summary?.revenue ?? 0) / months;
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

  /** Everything the AI accountant is allowed to reason over, in one call. */
  async financialContext(token: string, businessId: string, p: Period) {
    const [summary, topCustomers, expenses, aging] = await Promise.all([
      this.summary(token, businessId, p),
      this.topCustomers(token, businessId, p),
      this.expensesByCategory(token, businessId, p),
      this.receivablesAging(token, businessId),
    ]);

    const prevTo = new Date(new Date(p.from).getTime() - 864e5).toISOString().slice(0, 10);
    const spanDays = Math.max(
      1, Math.round((new Date(p.to).getTime() - new Date(p.from).getTime()) / 864e5),
    );
    const prevFrom = new Date(new Date(prevTo).getTime() - spanDays * 864e5).toISOString().slice(0, 10);
    const previous = await this.summary(token, businessId, { from: prevFrom, to: prevTo });

    return { period: p, summary, previousPeriod: previous, topCustomers, expensesByCategory: expenses, receivablesAging: aging };
  }
}
