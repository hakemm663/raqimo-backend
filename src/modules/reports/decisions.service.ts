import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { decide, ProductLine } from './decisions';
import { ReportsService } from './reports.service';

const NAMES = {
  month: { en: 'this month', ar: 'هذا الشهر' }, quarter: { en: 'this quarter', ar: 'هذا الربع' },
  ytd: { en: 'this year', ar: 'هذا العام' }, all: { en: 'so far', ar: 'حتى الآن' },
} as Record<string, { en: string; ar: string }>;
const num = (v: unknown) => Number(v ?? 0);

/** Reads the figures Postgres computed for one period and turns them into decisions. */
@Injectable()
export class DecisionsService {
  constructor(private readonly reports: ReportsService, private readonly supabase: SupabaseService) {}

  async forPeriod(token: string, businessId: string, period?: string) {
    const r = ReportsService.resolveHomePeriod(period);
    const range = { from: r.from, to: r.to };
    const [home, aging, debtors, customers, sold, costs, before, burn] = await Promise.all([
      this.reports.home(token, businessId, r) as Promise<any>,
      this.reports.receivablesAging(token, businessId) as Promise<any[]>,
      this.reports.topDebtors(token, businessId, 5) as Promise<any[]>,
      this.reports.topCustomers(token, businessId, range, 10) as Promise<any[]>,
      this.reports.topProducts(token, businessId, range, 50) as Promise<any[]>,
      this.reports.expensesByCategory(token, businessId, range) as Promise<any[]>,
      r.kind === 'all' ? Promise.resolve(null) : (this.reports.expensesByCategory(token, businessId, { from: r.prevFrom, to: r.prevTo }) as Promise<any[]>),
      this.reports.burnRate(token, businessId),
    ]);
    const products = await this.withProfit(token, businessId, sold ?? []);
    const cost = (rows: any[]) => rows.map((c) => ({ category: String(c.category ?? 'Other'), amount: num(c.amount) }));
    const late = (aging ?? []).filter((a) => !['not_due', 'no_due_date'].includes(a.bucket));
    const next90 = burn.monthly_expenses > 0 ? { expected: num(burn.expected_inflow_90d), costs: burn.monthly_expenses * 3 } : null;
    return {
      period: home.period,
      currency: home.currency_code as string,
      decisions: decide({
        currency: home.currency_code, periodName: NAMES[r.kind] ?? NAMES.month,
        net: num(home.net_cash), invoiced: num(home.invoiced), expenses: num(home.expenses),
        overdue: late.reduce((s, a) => s + num(a.amount), 0),
        debtors: (debtors ?? []).map((d) => ({ id: d.customer_id, name: d.name, outstanding: num(d.outstanding), oldestOverdueDays: num(d.oldest_overdue_days) })),
        customers: (customers ?? []).map((c) => ({ id: c.customer_id, name: c.name, invoiced: num(c.invoiced) })),
        products, costs: cost(costs ?? []), previousCosts: before ? cost(before) : null, next90,
      }),
      products, next90,
      previousCosts: before ? cost(before) : null,
    };
  }

  /** Revenue comes from Postgres; profit uses the cost recorded on the product today and stays null when there is none. */
  private async withProfit(token: string, businessId: string, sold: any[]): Promise<ProductLine[]> {
    const ids = sold.map((p) => p.product_id).filter(Boolean);
    const { data, error } = ids.length
      ? await this.supabase.forUser(token).from('products').select('id, cost_price, track_stock, stock_qty, low_stock_threshold, variant_label').eq('business_id', businessId).in('id', ids)
      : { data: [], error: null };
    if (error) throw dbError(error);
    const byId = new Map((data ?? []).map((p: any) => [p.id, p]));
    return sold.map((s) => {
      const p = byId.get(s.product_id) as any;
      const revenue = num(s.revenue), quantity = num(s.quantity);
      const profit = p?.cost_price != null ? revenue - quantity * num(p.cost_price) : null;
      return {
        id: s.product_id ?? null, name: p?.variant_label && !String(s.name).includes(p.variant_label) ? `${s.name} · ${p.variant_label}` : s.name, quantity, revenue, profit,
        marginPct: profit != null && revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : null,
        stock: p?.track_stock ? num(p.stock_qty) : null, reorderLevel: num(p?.low_stock_threshold),
      };
    });
  }
}
