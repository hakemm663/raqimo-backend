import { BadRequestException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';

export interface Period { from: string; to: string }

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
