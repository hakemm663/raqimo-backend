import { Injectable, Logger } from '@nestjs/common';
import { ReportsService } from '../../reports/reports.service';
import { AgentClient } from '../agent.client';
import { allowedAction, assessHealth, contradicts, unsupported } from '../audit-verdict';
import { InsightsService } from '../insights/insights.service';
import { completeWithModel } from '../model-call';
import { buildAuditFallback, buildScopeFallback, buildScopeWelcome, buildWelcome, isEmptyHome, scopeSystem } from './audit-copy';

/** The written health check on Home and on every screen. The model only phrases numbers Postgres computed. */
@Injectable()
export class BusinessAuditService {
  private readonly logger = new Logger(BusinessAuditService.name);
  constructor(
    private readonly reports: ReportsService,
    private readonly insights: InsightsService,
    private readonly agent: AgentClient,
  ) {}

  /**
   * The "Raqimo AI Executive Financial Audit" card. the model writes a short,
   * plain-language, bilingual business-health narrative — but ONLY phrases the
   * numbers computed by Postgres (same non-negotiable rule as /ai/ask). Always
   * returns content: if the model is disabled or fails, a deterministic fallback is
   * built from the insights engine, so the card never gets stuck on "Try again".
   */
  async executiveAudit(token: string, businessId: string) {
    const period = ReportsService.resolveHomePeriod('month');
    const [home, insightsRes, aging, debtors] = await Promise.all([
      this.reports.home(token, businessId, period).catch(() => null) as Promise<any>,
      this.insights.insights(token, businessId, 5).catch(() => ({ insights: [] as any[] })),
      (this.reports.receivablesAging?.(token, businessId) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
      (this.reports.topDebtors?.(token, businessId, 5) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
    ]);
    const insights = insightsRes.insights ?? [];
    const currency = home?.currency_code ?? 'EGP';
    const generatedAt = new Date().toISOString();

    // First-time / zero-data business: greet them warmly instead of showing
    // "you kept EGP 0" — and skip the wasted model call. This is the default
    // state EVERY new user sees before they add their first invoice/expense.
    if (isEmptyHome(home)) {
      return { source: 'welcome' as const, generatedAt, ...buildWelcome(), insights };
    }

    // The verdict is decided here from the numbers (F-13); the model may only phrase it.
    const health = assessHealth({
      currency,
      net_cash: Number(home?.net_cash ?? home?.net_profit ?? 0),
      collected: Number(home?.collected ?? 0),
      collection_rate: home?.collection_rate ?? null,
      outstanding: Number(home?.outstanding ?? 0),
      aging: Array.isArray(aging) ? aging : [],
      debtors: Array.isArray(debtors) ? debtors : [],
    });
    const verdictOut = { verdict: health.verdict, reasons: health.reasons.map(({ code, severity, en, ar }) => ({ code, severity, en, ar })) };
    const fallback = buildAuditFallback(home, insights, currency, health);
    if (!this.agent.ready()) {
      return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
    }

    try {
      const facts = {
        period: home.period,
        currency,
        // Canonical KPI names (contract E). Values come straight from the single
        // Home source, so the audit can never disagree with the Home cards.
        invoiced: home.invoiced, collected: home.collected, expenses: home.expenses,
        net_cash: home.net_cash, collection_rate: home.collection_rate,
        outstanding: home.outstanding, outstanding_invoice_count: home.outstanding_invoice_count,
        changes: {
          invoiced: home.invoiced_change_pct, collected: home.collected_change_pct,
          expenses: home.expenses_change_pct, net_cash: home.net_cash_change_pct,
        },
        overdue: health.overdue,
        verdict: health.verdict,
        verdict_reasons: health.reasons.map((r) => r.en),
        detected_insights: insights.map((i: any) => ({ id: i.id, en: i.body.en })),
      };

      const system = [
        'You are the CFO of a small business, writing a short executive audit for the owner in Raqimo.',
        'The owner knows nothing about accounting. No jargon. Warm, sharp, direct.',
        'RULES (non-negotiable):',
        '1. Every figure you mention must come VERBATIM from the FACTS block. Never compute, estimate, or invent a number.',
        '   FACTS.collection_rate is the share of the invoices ISSUED this month that is paid so far. FACTS.collected is all money received,',
        '   including payments for older invoices. Never put the two in one claim. Say spending is above money received only if net_cash is negative.',
        '2. A change value of null means "no comparison available" — do not describe a change for it.',
        '3. Return ONLY a JSON object with these keys, each a plain string:',
        '   { "headline_en", "headline_ar", "summary_en", "summary_ar",',
        '     "actions_en": [up to 3 short imperative next steps], "actions_ar": [same in Arabic] }',
        '4. headline: one punchy line on overall health. summary: 2–3 sentences. Mirror EN and AR meaning.',
        '5. FACTS.verdict is FINAL (healthy | needs_attention | at_risk). The headline must match it. Unless it is "healthy",',
        '   never call anything healthy, strong, great, solid or on track — lead with the first of FACTS.verdict_reasons.',
        '6. Never mention VAT, tax, tax registration or filing returns — there are no tax facts here and Raqimo cannot file them.',
        '7. Actions must be things the owner can do in Raqimo: send a payment reminder, call a customer, review or record expenses, create an invoice, set a budget.',
        `Currency is ${currency}. Format money plainly, e.g. "${currency} 38,618".`,
      ].join('\n');

      const raw = await completeWithModel(this.agent, 
        [{ role: 'system', content: system }, { role: 'user', content: 'FACTS:\n' + JSON.stringify(facts) }],
        { json: true, maxTokens: 700, meter: { businessId, kind: 'ai_audit' } },
      );
      const p = JSON.parse(raw.content ?? '{}');
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
      const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).slice(0, 3) : []);

      const headlineEn = str(p.headline_en), headlineAr = str(p.headline_ar);
      const summaryEn = str(p.summary_en), summaryAr = str(p.summary_ar);
      // If the model gave us an unusable payload, fall back rather than show a broken card.
      if (!headlineEn || !headlineAr || !summaryEn || !summaryAr) {
        return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
      }
      // A model that contradicts the numbers ("healthy" with money 111 days late) or talks tax is not shown.
      if ([headlineEn, headlineAr, summaryEn, summaryAr].some((t) => contradicts(t, health.verdict) || unsupported(t, facts, Number(home.net_cash ?? 0)))) {
        this.logger.warn(`executiveAudit: model text contradicted verdict ${health.verdict}; using deterministic copy`);
        return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
      }
      const actionsAr = arr(p.actions_ar);
      const actions = arr(p.actions_en)
        .map((en: string, idx: number) => ({ en, ar: actionsAr[idx] ?? en }))
        .filter((a) => allowedAction(a.en) && allowedAction(a.ar));
      return {
        source: 'ai' as const,
        generatedAt,
        headline: { en: headlineEn, ar: headlineAr },
        summary: { en: summaryEn, ar: summaryAr },
        actions: actions.length ? actions : fallback.actions,
        ...verdictOut,
        insights,
      };
    } catch (e) {
      this.logger.warn(`executiveAudit fell back to deterministic: ${(e as Error).message}`);
      return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
    }
  }

  /**
   * ONE reusable AI analysis surface for every screen. Postgres computes the
   * numbers; the model phrases a short, plain-language, bilingual CFO note grounded
   * ONLY in those numbers (same non-negotiable rule as /ai/ask + /ai/audit).
   * Always returns content: a deterministic fallback when the model is off/fails,
   * and a warm welcome for a screen with no data yet — so no card ever gets stuck.
   *
   * scope: overview (→ executive audit) | customers | expenses | cashflow | invoices
   */
  async screenAnalysis(token: string, businessId: string, scopeRaw?: string) {
    const allowed = ['overview', 'customers', 'expenses', 'cashflow', 'invoices'];
    const scope = allowed.includes((scopeRaw ?? '').toLowerCase())
      ? (scopeRaw as string).toLowerCase()
      : 'overview';

    if (scope === 'overview') {
      return { scope, ...(await this.executiveAudit(token, businessId)) };
    }

    const r = ReportsService.resolveHomePeriod('month');
    const period = { from: r.from, to: r.to };
    const generatedAt = new Date().toISOString();

    const { currency, facts, empty, health } = await this.gatherScope(token, businessId, scope, r, period);
    const verdictOut = health ? { verdict: health.verdict, reasons: health.reasons.map(({ code, severity, en, ar }) => ({ code, severity, en, ar })) } : {};

    if (empty) {
      return { source: 'welcome' as const, scope, generatedAt, ...buildScopeWelcome(scope) };
    }

    const fallback = { ...buildScopeFallback(scope, facts, currency, health), ...verdictOut };
    if (!this.agent.ready()) {
      return { source: 'fallback' as const, scope, generatedAt, ...fallback };
    }

    try {
      const raw = await completeWithModel(this.agent, 
        [
          { role: 'system', content: scopeSystem(scope, currency) },
          { role: 'user', content: 'FACTS:\n' + JSON.stringify(facts) },
        ],
        { json: true, maxTokens: 600, meter: { businessId, kind: 'ai_screen' } },
      );
      const p = JSON.parse(raw.content ?? '{}');
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
      const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).slice(0, 3) : []);
      const hEn = str(p.headline_en), hAr = str(p.headline_ar), sEn = str(p.summary_en), sAr = str(p.summary_ar);
      if (!hEn || !hAr || !sEn || !sAr) {
        return { source: 'fallback' as const, scope, generatedAt, ...fallback };
      }
      // The model may only phrase the verdict: an upbeat note on a business at risk falls back.
      if (health && [hEn, hAr, sEn, sAr].some((t) => contradicts(t, health.verdict))) {
        this.logger.warn(`screenAnalysis(${scope}) contradicted verdict ${health.verdict}; using deterministic note`);
        return { source: 'fallback' as const, scope, generatedAt, ...fallback };
      }
      return {
        source: 'ai' as const,
        scope,
        generatedAt,
        headline: { en: hEn, ar: hAr },
        summary: { en: sEn, ar: sAr },
        actions: arr(p.actions_en).map((en: string, i: number) => ({ en, ar: arr(p.actions_ar)[i] ?? en }))
          .filter((a: { en: string; ar: string }) => allowedAction(a.en) && allowedAction(a.ar)),
        ...verdictOut,
      };
    } catch (e) {
      this.logger.warn(`screenAnalysis(${scope}) fell back to deterministic: ${(e as Error).message}`);
      return { source: 'fallback' as const, scope, generatedAt, ...fallback };
    }
  }

  /** Gather the deterministic facts a scope needs, reusing existing report RPCs. */
  private async gatherScope(
    token: string, businessId: string, scope: string,
    r: ReturnType<typeof ReportsService.resolveHomePeriod>, period: { from: string; to: string },
  ): Promise<{ currency: string; facts: any; empty: boolean; health?: ReturnType<typeof assessHealth> }> {
    switch (scope) {
      case 'customers': {
        const [top, debtors] = await Promise.all([
          this.reports.topCustomers(token, businessId, period, 5).catch(() => []) as Promise<any[]>,
          this.reports.topDebtors(token, businessId, 5).catch(() => []) as Promise<any[]>,
        ]);
        const empty = !(Array.isArray(top) && top.length) && !(Array.isArray(debtors) && debtors.length);
        return {
          currency: 'EGP',
          facts: { period, top_customers: top ?? [], top_debtors: debtors ?? [] },
          empty,
        };
      }
      case 'expenses': {
        const [cur, prev, burn] = await Promise.all([
          this.reports.expensesByCategory(token, businessId, period).catch(() => []) as Promise<any[]>,
          this.reports.expensesByCategory(token, businessId, { from: r.prevFrom, to: r.prevTo }).catch(() => []) as Promise<any[]>,
          this.reports.burnRate(token, businessId).catch(() => null) as Promise<any>,
        ]);
        const total = (cur ?? []).reduce((s: number, c: any) => s + Number(c.amount ?? 0), 0);
        return {
          currency: 'EGP',
          facts: { period, by_category: cur ?? [], prev_by_category: prev ?? [], burn },
          empty: total <= 0,
        };
      }
      case 'cashflow': {
        const [forecast, burn, home, aging, debtors] = await Promise.all([
          this.reports.cashFlowForecast(token, businessId, 90).catch(() => null) as Promise<any>,
          this.reports.burnRate(token, businessId).catch(() => null) as Promise<any>,
          this.reports.home(token, businessId, r).catch(() => null) as Promise<any>,
          (this.reports.receivablesAging?.(token, businessId) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
          (this.reports.topDebtors?.(token, businessId, 5) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
        ]);
        const empty = isEmptyHome(home) && !(forecast && Number(forecast.expected_total) > 0);
        const currency = home?.currency_code ?? 'EGP';
        // "Healthy" is decided from the same rules as the Home audit (net cash, overdue age, collection
        // rate) — never from burn rate alone, which ignores money stuck in old unpaid invoices.
        const health = assessHealth({
          currency,
          net_cash: Number(home?.net_cash ?? home?.net_profit ?? 0),
          collected: Number(home?.collected ?? 0),
          collection_rate: home?.collection_rate ?? null,
          outstanding: Number(home?.outstanding ?? 0),
          aging: Array.isArray(aging) ? aging : [],
          debtors: Array.isArray(debtors) ? debtors : [],
        });
        return {
          currency,
          facts: {
            forecast, burn,
            outstanding: home?.outstanding ?? 0,
            outstanding_invoice_count: home?.outstanding_invoice_count ?? 0,
            ...health.overdue,
            verdict: health.verdict,
            verdict_reasons: health.reasons.map((x) => x.en),
          },
          empty,
          health,
        };
      }
      case 'invoices':
      default: {
        const [aging, home] = await Promise.all([
          this.reports.receivablesAging(token, businessId).catch(() => []) as Promise<any[]>,
          this.reports.home(token, businessId, r).catch(() => null) as Promise<any>,
        ]);
        return {
          currency: home?.currency_code ?? 'EGP',
          facts: {
            revenue: home?.revenue ?? 0,
            collected: home?.collected ?? 0,
            outstanding: home?.outstanding ?? 0,
            outstanding_invoice_count: home?.outstanding_invoice_count ?? 0,
            collection_rate: home?.collection_rate ?? null,
            aging: aging ?? [],
          },
          empty: isEmptyHome(home),
        };
      }
    }
  }
}
