/**
 * The CFO insights engine — pure, deterministic, bilingual.
 *
 * Speaks like a sharp advisor to a shop owner who knows nothing about
 * accounting: no jargon, lead with money and a concrete next step. Every
 * generator is a pure function of the snapshot, so thresholds and ranking are
 * pinned by unit tests (see insights.engine.spec.ts). Returns [] when there is
 * genuinely nothing useful to say, so the client shows a calm empty state.
 *
 * ── Catalogue (id → tier → when it fires) ──────────────────────────────────
 *   overdue_invoices  5  any overdue balance exists            (urgent if 90d+)
 *   cash_burn         5  spending more than collected monthly  (urgent if runway < 3mo)
 *   top_debtor        4  someone owes an open balance
 *   low_collection    3  collection_rate < 70% and revenue > 0
 *   vat_reminder      3  current month is an Egyptian VAT filing month
 *   spend_spike       2  expenses up > 25% vs the prior period
 *   setup_gap         1.5  account < 100% complete
 *   net_positive      1  net profit is positive this period
 *   money_incoming    0.8  money is forecast to arrive in the next 90 days
 *
 * Ranking: score = tier · 1e9 + |money impact|, so tier dominates and the
 * amount breaks ties within a tier. The top `limit` (default 3) survive.
 */
import {
  Insight,
  InsightSeverity,
  InsightsOptions,
  InsightsSnapshot,
  InsightTone,
} from './insights.types';

// ── Thresholds (kept here so tests pin them) ───────────────────────────────
export const THRESHOLDS = {
  lowCollectionRatePct: 70,
  spendSpikePct: 25,
  lowRunwayMonths: 3,
  overdue90Days: 90,
  defaultLimit: 3,
};

const TIER = {
  overdue: 5,
  burn: 5,
  debtor: 4,
  lowCollection: 3,
  vat: 3,
  spendSpike: 2,
  setup: 1.5,
  netPositive: 1,
  incoming: 0.8,
};

const SEVERITY_OF: Record<InsightTone, InsightSeverity> = {
  urgent: 'high',
  warning: 'medium',
  info: 'low',
  positive: 'low',
};

/** Bilingual labels for expense categories (from the AI expense enum). */
const CATEGORY_LABELS: Record<string, { en: string; ar: string }> = {
  rent: { en: 'rent', ar: 'الإيجار' },
  salaries: { en: 'salaries', ar: 'الرواتب' },
  utilities: { en: 'utilities', ar: 'المرافق' },
  materials: { en: 'materials', ar: 'المواد' },
  marketing: { en: 'marketing', ar: 'التسويق' },
  travel: { en: 'travel', ar: 'السفر' },
  equipment: { en: 'equipment', ar: 'المعدات' },
  maintenance: { en: 'maintenance', ar: 'الصيانة' },
  tax: { en: 'tax', ar: 'الضرائب' },
  other: { en: 'other costs', ar: 'مصروفات أخرى' },
};

/** Whole-currency amount with thousands separators, e.g. "EGP 7,120" / "7,120 ج.م". */
function money(amount: number, currency: string, ar: boolean): string {
  const rounded = Math.round(Math.abs(amount));
  const grouped = rounded.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return ar ? `${grouped} ${currency}` : `${currency} ${grouped}`;
}

type Draft = { tier: number; impact: number; insight: Insight };

/**
 * Build a ranked, capped list of insights from a data snapshot. Pure.
 */
export function buildInsights(snapshot: InsightsSnapshot, opts: InsightsOptions = {}): Insight[] {
  const cur = snapshot.currency || 'EGP';
  const drafts: Draft[] = [];
  const push = (tier: number, impact: number, insight: Insight) => drafts.push({ tier, impact, insight });

  // ── overdue_invoices ─────────────────────────────────────────────────────
  if (snapshot.aging?.length) {
    const overdue = snapshot.aging.filter((b) => ['1_30', '31_60', '61_90', '90_plus'].includes(b.bucket));
    const count = overdue.reduce((s, b) => s + b.invoice_count, 0);
    const total = overdue.reduce((s, b) => s + b.amount, 0);
    const has90 = overdue.some((b) => b.bucket === '90_plus' && b.invoice_count > 0);
    if (count > 0 && total > 0) {
      const tone: InsightTone = has90 ? 'urgent' : 'warning';
      push(TIER.overdue, total, {
        id: 'overdue_invoices',
        severity: SEVERITY_OF[tone], tone,
        title: {
          en: count === 1 ? '1 invoice is overdue' : `${count} invoices are overdue`,
          ar: count === 1 ? 'فاتورة واحدة متأخرة' : `${count} فواتير متأخرة`,
        },
        body: {
          en: `A quick reminder could bring in ${money(total, cur, false)}.`,
          ar: `تذكير بسيط ممكن يرجّعلك ${money(total, cur, true)}.`,
        },
        action: { type: 'invoice' },
        metric: { key: 'overdue_amount', value: round2(total), currency: cur },
      });
    }
  }

  // ── cash_burn ────────────────────────────────────────────────────────────
  if (snapshot.burn?.burning && snapshot.burn.monthly_burn > 0) {
    const burn = snapshot.burn;
    const lowRunway = burn.runway_months != null && burn.runway_months < THRESHOLDS.lowRunwayMonths;
    const tone: InsightTone = lowRunway ? 'urgent' : 'warning';
    const runwayEn = lowRunway ? ` At this rate you have about ${trimNum(burn.runway_months as number)} months of runway.` : '';
    const runwayAr = lowRunway ? ` بالمعدل ده عندك حوالي ${trimNum(burn.runway_months as number)} شهور بس.` : '';
    push(lowRunway ? TIER.burn : TIER.burn - 0.5, burn.monthly_burn, {
      id: 'cash_burn',
      severity: SEVERITY_OF[tone], tone,
      title: { en: 'Spending more than you collect', ar: 'بتصرف أكتر من اللي بتحصّله' },
      body: {
        en: `You're spending ${money(burn.monthly_burn, cur, false)} more than you collect each month.${runwayEn}`,
        ar: `بتصرف ${money(burn.monthly_burn, cur, true)} أكتر من اللي بتحصّله كل شهر.${runwayAr}`,
      },
      action: { type: 'expense' },
      metric: { key: 'monthly_burn', value: round2(burn.monthly_burn), currency: cur },
    });
  }

  // ── top_debtor ───────────────────────────────────────────────────────────
  const topDebtor = (snapshot.debtors ?? []).filter((d) => d.outstanding > 0)
    .sort((a, b) => b.outstanding - a.outstanding)[0];
  if (topDebtor) {
    const days = topDebtor.oldest_overdue_days;
    const ageEn = days > 0 ? ` It's your oldest unpaid — ${days} day${days === 1 ? '' : 's'} overdue. Nudge them first.` : ' Nudge them first.';
    const ageAr = days > 0 ? ` وده أقدم دين — متأخر ${days} يوم. تابعه الأول.` : ' تابعه الأول.';
    const tone: InsightTone = days >= THRESHOLDS.overdue90Days ? 'urgent' : 'warning';
    push(TIER.debtor, topDebtor.outstanding, {
      id: 'top_debtor',
      severity: SEVERITY_OF[tone], tone,
      title: {
        en: `${topDebtor.name} owes you ${money(topDebtor.outstanding, cur, false)}`,
        ar: `${topDebtor.name} عليه ${money(topDebtor.outstanding, cur, true)}`,
      },
      body: {
        en: `${money(topDebtor.outstanding, cur, false)} is your biggest open balance.${ageEn}`,
        ar: `${money(topDebtor.outstanding, cur, true)} أكبر رصيد مفتوح عندك.${ageAr}`,
      },
      action: { type: 'customer', target_id: topDebtor.customer_id || undefined },
      metric: { key: 'outstanding', value: round2(topDebtor.outstanding), currency: cur },
    });
  }

  // ── low_collection ───────────────────────────────────────────────────────
  const c = snapshot.current;
  if (c && c.revenue > 0 && c.collection_rate < THRESHOLDS.lowCollectionRatePct) {
    const toChase = Math.max(0, c.revenue - c.collected);
    push(TIER.lowCollection, toChase, {
      id: 'low_collection',
      severity: 'medium', tone: 'warning',
      title: {
        en: `You've collected ${Math.round(c.collection_rate)}% of what you billed`,
        ar: `حصّلت ${Math.round(c.collection_rate)}% من اللي فوترته`,
      },
      body: {
        en: `${money(toChase, cur, false)} is still to chase.`,
        ar: `لسه ${money(toChase, cur, true)} محتاج تحصّلهم.`,
      },
      action: { type: 'invoice' },
      metric: { key: 'to_chase', value: round2(toChase), currency: cur },
    });
  }

  // ── vat_reminder ─────────────────────────────────────────────────────────
  const month = Number(snapshot.today?.slice(5, 7)); // 1–12
  if ([3, 6, 9, 12].includes(month)) {
    const q = { 3: 'Q1', 6: 'Q2', 9: 'Q3', 12: 'Q4' }[month] as string;
    push(TIER.vat, 0, {
      id: 'vat_reminder',
      severity: 'medium', tone: 'info',
      title: { en: `VAT return due: ${q}`, ar: `إقرار ضريبة القيمة المضافة: ${q}` },
      body: {
        en: `Your ${q} VAT return is due this month. The VAT summary report has everything you need.`,
        ar: `إقرار ${q} مستحق هذا الشهر. تقرير ضريبة القيمة المضافة فيه كل اللي محتاجه.`,
      },
      action: { type: 'none' },
      metric: { key: 'vat_quarter', value: month, currency: cur },
    });
  }

  // ── spend_spike ──────────────────────────────────────────────────────────
  const curExp = c?.expenses ?? sumCategories(snapshot.expensesByCategory);
  const prevExp = snapshot.previous?.expenses ?? sumCategories(snapshot.prevExpensesByCategory);
  if (!(snapshot.burn?.burning) && prevExp > 0 && curExp > 0) {
    const pct = ((curExp - prevExp) / prevExp) * 100;
    if (pct > THRESHOLDS.spendSpikePct) {
      const top = [...(snapshot.expensesByCategory ?? [])].sort((a, b) => b.amount - a.amount)[0];
      const catEn = top ? ` — mostly on ${categoryLabel(top.category).en}` : '';
      const catAr = top ? ` — أغلبها في ${categoryLabel(top.category).ar}` : '';
      push(TIER.spendSpike, curExp - prevExp, {
        id: 'spend_spike',
        severity: 'low', tone: 'info',
        title: {
          en: `Spending jumped ${Math.round(pct)}% vs last period`,
          ar: `مصروفاتك زادت ${Math.round(pct)}% عن الفترة اللي فاتت`,
        },
        body: {
          en: `You spent ${money(curExp, cur, false)}${catEn}. Worth a look.`,
          ar: `صرفت ${money(curExp, cur, true)}${catAr}. محتاج تراجع.`,
        },
        action: { type: 'expense' },
        metric: { key: 'expenses_change_pct', value: round2(pct), currency: cur },
      });
    }
  }

  // ── setup_gap ────────────────────────────────────────────────────────────
  if (snapshot.setup && snapshot.setup.percent < 100 && snapshot.setup.missing.length) {
    const next = snapshot.setup.missing[0];
    push(TIER.setup, snapshot.setup.percent, {
      id: 'setup_gap',
      severity: 'low', tone: 'info',
      title: {
        en: `Your account is ${snapshot.setup.percent}% ready`,
        ar: `حسابك جاهز بنسبة ${snapshot.setup.percent}%`,
      },
      body: { en: `Next step: ${next.labelEn}.`, ar: `الخطوة الجاية: ${next.labelAr}.` },
      action: { type: 'profile', target_id: next.key },
      metric: { key: 'setup_percent', value: snapshot.setup.percent, currency: cur },
    });
  }

  // ── net_positive ─────────────────────────────────────────────────────────
  if (c && c.net_profit > 0) {
    const up = ReportsChange(snapshot);
    const grew = up != null && up > 0;
    push(TIER.netPositive, c.net_profit, {
      id: 'net_positive',
      severity: 'low', tone: 'positive',
      title: { en: `You're on track to keep ${money(c.net_profit, cur, false)}`, ar: `أنت في طريقك تحتفظ بـ ${money(c.net_profit, cur, true)}` },
      body: {
        en: grew ? `That's up ${Math.round(up as number)}% on the prior period. Nice work.` : 'Nice work this period.',
        ar: grew ? `بزيادة ${Math.round(up as number)}% عن الفترة اللي فاتت. شغل كويس.` : 'شغل كويس الفترة دي.',
      },
      action: { type: 'none' },
      metric: { key: 'net_profit', value: round2(c.net_profit), currency: cur },
    });
  }

  // ── money_incoming ───────────────────────────────────────────────────────
  if (snapshot.forecast && snapshot.forecast.expected_total > 0) {
    push(TIER.incoming, snapshot.forecast.expected_total, {
      id: 'money_incoming',
      severity: 'low', tone: 'positive',
      title: { en: `${money(snapshot.forecast.expected_total, cur, false)} coming in`, ar: `${money(snapshot.forecast.expected_total, cur, true)} قادمة إليك` },
      body: {
        en: `You'll collect about ${money(snapshot.forecast.expected_total, cur, false)} over the next 90 days.`,
        ar: `متوقع تحصّل حوالي ${money(snapshot.forecast.expected_total, cur, true)} خلال ٩٠ يوم.`,
      },
      action: { type: 'none' },
      metric: { key: 'expected_inflow_90d', value: round2(snapshot.forecast.expected_total), currency: cur },
    });
  }

  const limit = Math.max(0, opts.limit ?? THRESHOLDS.defaultLimit);
  return drafts
    .sort((a, b) => (b.tier - a.tier) || (Math.abs(b.impact) - Math.abs(a.impact)))
    .slice(0, limit)
    .map((d) => d.insight);
}

// ── helpers ─────────────────────────────────────────────────────────────────
function round2(v: number): number { return Number(v.toFixed(2)); }
function sumCategories(rows?: { amount: number }[]): number {
  return (rows ?? []).reduce((s, r) => s + Number(r.amount ?? 0), 0);
}
function categoryLabel(cat: string): { en: string; ar: string } {
  return CATEGORY_LABELS[cat] ?? { en: cat, ar: cat };
}
function trimNum(v: number): string { return v === Math.round(v) ? String(Math.round(v)) : String(v); }
/** Signed net-profit change vs the prior period, or null when no basis. */
function ReportsChange(s: InsightsSnapshot): number | null {
  const prev = s.previous?.net_profit;
  const curr = s.current?.net_profit;
  if (curr == null || !prev) return null;
  return Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(1));
}
