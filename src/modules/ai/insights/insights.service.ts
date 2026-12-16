import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../../supabase/supabase.service';
import { ReportsService } from '../../reports/reports.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { buildInsights } from './insights.engine';
import {
  AgingBucketSnapshot,
  CategorySpendSnapshot,
  DebtorSnapshot,
  Insight,
  InsightsSnapshot,
  KpiBlock,
} from './insights.types';

/**
 * Gathers a snapshot of the business's real data (RLS-scoped, server-side) and
 * runs the pure {@link buildInsights} engine over it. This is the ONE engine
 * behind the Home "smart tips" card and (later) push notifications — the client
 * does no analysis of its own.
 */
@Injectable()
export class InsightsService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly reports: ReportsService,
    private readonly notifications: NotificationsService,
  ) {}

  async insights(token: string, businessId: string, limit = 3): Promise<{ generatedAt: string; count: number; insights: Insight[] }> {
    // Canonical Home window (current calendar month vs last) — same as GET /reports/home.
    const period = ReportsService.resolveHomePeriod('month');
    const prevPeriod = { from: period.prevFrom, to: period.prevTo };

    const [analytics, debtors, aging, expensesByCat, prevExpensesByCat, forecast, burn, setup] = await Promise.all([
      this.reports.homeAnalyticsRaw(token, businessId, period).catch(() => null),
      this.reports.topDebtors(token, businessId, 5).catch(() => []) as Promise<DebtorSnapshot[]>,
      this.reports.receivablesAging(token, businessId).catch(() => []) as Promise<AgingBucketSnapshot[]>,
      this.reports.expensesByCategory(token, businessId, { from: period.from, to: period.to }).catch(() => []) as Promise<CategorySpendSnapshot[]>,
      this.reports.expensesByCategory(token, businessId, prevPeriod).catch(() => []) as Promise<CategorySpendSnapshot[]>,
      this.reports.cashFlowForecast(token, businessId, 90).catch(() => null) as Promise<any>,
      this.reports.burnRate(token, businessId).catch(() => null) as Promise<any>,
      this.notifications.accountHealth(token, businessId).catch(() => null) as Promise<any>,
    ]);

    const snapshot: InsightsSnapshot = {
      currency: (analytics?.currency as string) ?? 'EGP',
      today: new Date().toISOString().slice(0, 10),
      current: kpi(analytics?.current),
      previous: kpi(analytics?.previous),
      debtors: Array.isArray(debtors) ? debtors.map(normalizeDebtor) : [],
      aging: Array.isArray(aging) ? aging.map(normalizeAging) : [],
      expensesByCategory: Array.isArray(expensesByCat) ? expensesByCat.map(normalizeCat) : [],
      prevExpensesByCategory: Array.isArray(prevExpensesByCat) ? prevExpensesByCat.map(normalizeCat) : [],
      forecast: forecast ? { expected_total: num(forecast.expected_total), overdue_amount: num(forecast.overdue_amount) } : undefined,
      burn: burn ? { burning: !!burn.burning, monthly_burn: num(burn.monthly_burn), runway_months: burn.runway_months ?? null } : undefined,
      setup: setup ? { percent: num(setup.percent), missing: (setup.missing ?? []).map((m: any) => ({ key: m.key, labelEn: m.labelEn, labelAr: m.labelAr })) } : undefined,
    };

    const insights = buildInsights(snapshot, { limit });
    this.storeInsights(businessId, insights).catch(() => { /* non-critical */ });
    return { generatedAt: new Date().toISOString(), count: insights.length, insights };
  }

  /** Upsert computed insights into ai_insights for history / deduplication. */
  private async storeInsights(businessId: string, insights: Insight[]): Promise<void> {
    if (!insights.length) return;
    const admin = this.supabase.admin();
    const rows = insights.map((i) => ({
      business_id: businessId,
      kind: i.id,
      severity: i.severity,
      tone: i.tone,
      title_en: i.title.en,
      title_ar: i.title.ar,
      body_en: i.body.en,
      body_ar: i.body.ar,
      action_type: i.action.type,
      action_target_id: i.action.target_id ?? null,
      metric_key: i.metric?.key ?? null,
      metric_value: i.metric?.value ?? null,
      metric_currency: i.metric?.currency ?? null,
      generated_at: new Date().toISOString(),
    }));
    await admin.from('ai_insights').upsert(rows, { onConflict: 'business_id,kind' });
  }
}

const num = (v: unknown) => Number(v ?? 0);

function kpi(block: any): KpiBlock | undefined {
  if (!block) return undefined;
  // Canonical-or-legacy column reads so insights consume the SAME figures as
  // /reports/home whichever column names data-platform's RPC ships (contract E).
  return {
    revenue: num(block.invoiced ?? block.revenue),
    collected: num(block.collected),
    expenses: num(block.expenses),
    net_profit: block.net_cash != null ? num(block.net_cash) : num(block.net_profit),
    collection_rate: num(block.collection_rate),
  };
}

function normalizeDebtor(d: any): DebtorSnapshot {
  return {
    customer_id: d.customer_id ?? '',
    name: d.name ?? '',
    outstanding: num(d.outstanding),
    oldest_overdue_days: num(d.oldest_overdue_days),
    overdue_count: num(d.overdue_count),
  };
}

function normalizeAging(a: any): AgingBucketSnapshot {
  return { bucket: a.bucket ?? '', amount: num(a.amount), invoice_count: num(a.invoice_count) };
}

function normalizeCat(cRow: any): CategorySpendSnapshot {
  return { category: cRow.category ?? 'other', amount: num(cRow.amount) };
}
