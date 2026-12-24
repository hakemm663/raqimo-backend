/**
 * The health verdict of the executive audit (/ai/audit), decided in code from the
 * numbers — never by the model. The model only phrases it.
 *
 * Why: the audit called cash flow "healthy" next to EGP 2,000 unpaid for 111 days
 * (product audit F-13). A month can look fine on net cash while old receivables
 * rot; these rules make such facts cap the verdict.
 */

export type Verdict = 'healthy' | 'needs_attention' | 'at_risk';

export interface AgingBucket { bucket: string; amount: number | string; invoice_count?: number | string }
export interface Debtor { name: string; outstanding: number | string; oldest_overdue_days: number | string }

export interface HealthInput {
  currency: string;
  net_cash: number;
  collected: number;
  collection_rate: number | null;
  outstanding: number;
  aging: AgingBucket[];
  debtors: Debtor[];
}

export interface Reason { code: string; severity: Exclude<Verdict, 'healthy'>; en: string; ar: string }

export interface OverdueFacts {
  overdue_amount: number;          // past due date, any age
  overdue_over_30_amount: number;
  overdue_over_90_amount: number;
  oldest_overdue_days: number;
  largest_late_debtor: { name: string; outstanding: number; oldest_overdue_days: number } | null;
}

/** Thresholds — named so the rules read like the policy they are. */
export const RULES = {
  LONG_OVERDUE_DAYS: 90,
  LATE_DAYS: 30,
  OVERDUE_SHARE_WATCH: 0.5,     // half of what you're owed is already late
  COLLECTION_RATE_WATCH: 50,
  COLLECTION_RATE_RISK: 25,
} as const;

const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const RANK: Record<Verdict, number> = { healthy: 0, needs_attention: 1, at_risk: 2 };

export function overdueFacts(aging: AgingBucket[], debtors: Debtor[]): OverdueFacts {
  const amount = (...buckets: string[]) => aging.filter((b) => buckets.includes(b.bucket)).reduce((s, b) => s + n(b.amount), 0);
  const late = debtors
    .map((d) => ({ name: String(d.name ?? ''), outstanding: n(d.outstanding), oldest_overdue_days: Math.round(n(d.oldest_overdue_days)) }))
    .filter((d) => d.oldest_overdue_days > 0 && d.outstanding > 0)
    .sort((a, b) => b.outstanding - a.outstanding);
  const fromAging = aging.some((b) => b.bucket === '90_plus' && n(b.amount) > 0) ? RULES.LONG_OVERDUE_DAYS + 1
    : aging.some((b) => b.bucket === '61_90' && n(b.amount) > 0) ? 61
    : aging.some((b) => b.bucket === '31_60' && n(b.amount) > 0) ? 31
    : aging.some((b) => b.bucket === '1_30' && n(b.amount) > 0) ? 1 : 0;
  return {
    overdue_amount: amount('1_30', '31_60', '61_90', '90_plus'),
    overdue_over_30_amount: amount('31_60', '61_90', '90_plus'),
    overdue_over_90_amount: amount('90_plus'),
    oldest_overdue_days: Math.max(fromAging, ...late.map((d) => d.oldest_overdue_days), 0),
    largest_late_debtor: late[0] ?? null,
  };
}

/** The verdict and the reasons behind it, worst first. Pure: same numbers → same verdict. */
export function assessHealth(input: HealthInput): { verdict: Verdict; reasons: Reason[]; overdue: OverdueFacts } {
  const money = (v: number) => `${input.currency} ${Math.round(v).toLocaleString('en-US')}`;
  const o = overdueFacts(input.aging ?? [], input.debtors ?? []);
  const reasons: Reason[] = [];
  const who = o.largest_late_debtor;

  if (input.net_cash < 0) {
    reasons.push({ code: 'negative_net_cash', severity: 'at_risk',
      en: `You spent ${money(-input.net_cash)} more than you collected this month`,
      ar: `صرفت ${money(-input.net_cash)} أكتر من اللي حصّلته الشهر ده` });
  }
  if (o.overdue_over_90_amount > 0) {
    const severe = input.collected <= 0 || o.overdue_amount >= input.collected;
    const forEn = who && who.oldest_overdue_days > RULES.LONG_OVERDUE_DAYS ? `for ${who.oldest_overdue_days} days (${who.name})` : `for more than ${RULES.LONG_OVERDUE_DAYS} days`;
    const forAr = who && who.oldest_overdue_days > RULES.LONG_OVERDUE_DAYS ? `من ${who.oldest_overdue_days} يوم (${who.name})` : `من أكتر من ${RULES.LONG_OVERDUE_DAYS} يوم`;
    reasons.push({ code: 'long_overdue', severity: severe ? 'at_risk' : 'needs_attention',
      en: `${money(o.overdue_over_90_amount)} has been unpaid ${forEn}`,
      ar: `${money(o.overdue_over_90_amount)} لسه متدفعتش ${forAr}` });
  } else if (o.overdue_over_30_amount > 0) {
    reasons.push({ code: 'late_receivables', severity: 'needs_attention',
      en: `${money(o.overdue_over_30_amount)} is more than ${RULES.LATE_DAYS} days late`,
      ar: `${money(o.overdue_over_30_amount)} متأخرة أكتر من ${RULES.LATE_DAYS} يوم` });
  }
  if (input.outstanding > 0 && o.overdue_amount >= input.outstanding * RULES.OVERDUE_SHARE_WATCH && !reasons.some((r) => r.code === 'long_overdue' || r.code === 'late_receivables')) {
    reasons.push({ code: 'overdue_share', severity: 'needs_attention',
      en: `${money(o.overdue_amount)} of the ${money(input.outstanding)} you're owed is past due`,
      ar: `${money(o.overdue_amount)} من ${money(input.outstanding)} مستحقة عدّى ميعادها` });
  }
  if (input.collection_rate != null && input.collection_rate < RULES.COLLECTION_RATE_WATCH) {
    reasons.push({ code: 'low_collection', severity: input.collection_rate < RULES.COLLECTION_RATE_RISK ? 'at_risk' : 'needs_attention',
      en: `Only ${Math.round(input.collection_rate)}% of this month's invoices are paid so far`,
      ar: `${Math.round(input.collection_rate)}% بس من فواتير الشهر ده اتدفعت` });
  }
  reasons.sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  const verdict: Verdict = reasons.length ? reasons[0].severity : 'healthy';
  return { verdict, reasons, overdue: o };
}

// Words that declare things fine. Not allowed unless the verdict is healthy.
const UPBEAT = /\b(healthy|strong|great|excellent|solid|on track|in good shape|thriving|good position|doing well)\b|صحي|ممتاز|قوي|كويس|ماشي تمام|في الطريق الصح|مستقر|وضع جيد/i;
// Tax claims or filings: the audit has no tax facts and Raqimo can't file returns.
const TAX = /\b(vat|tax|taxes|tax return)\b|ضريب|إقرار|اقرار/i;

/** True when the model's text contradicts the computed verdict or talks about tax it has no facts for. */
export function contradicts(text: string, verdict: Verdict): boolean {
  return (verdict !== 'healthy' && UPBEAT.test(text)) || TAX.test(text);
}

// "You spend more than you collect", in any of the ways a model says it.
const OVERSPENT = /\b(expenses?|spending|costs?|spent)\b[^.]{0,40}\b(exceed(s|ed|ing)?|outpac(e|es|ed|ing)|higher than|more than|above|over)\b[^.]{0,30}\b(collect\w*|receiv\w*|income|revenue|came in)\b|(المصروفات|صرفت|بتصرف)[^.]{0,30}(أكتر|أكثر|أعلى|تجاوز\w*)/i;
// A month that kept money has no "burn", deficit or loss, however the sentence is built.
const LOSS = /\b(cash[- ]?burn\w*|burn(ing|s)?( rate| through)?|deficit|shortfall|net loss|at a loss|losing money|negative (cash|net|balance)|cash[- ]negative|in the red|outflows? (exceed|outpac)\w*)\b|(عجز|خسارة|خسائر|نزيف|بالسالب|تخسر|بتخسر|حرق النقد)/i;
/** Money in the text, as whole numbers: "EGP 596,600" → 596600. */
const moneyIn = (text: string) => [...text.matchAll(/(?:EGP|USD|SAR|AED|EUR|جنيه)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:EGP|USD|SAR|AED|EUR|جنيه)/gi)]
  .map((m) => Math.round(Number((m[1] ?? m[2]).replace(/,/g, ''))));

/** True when the text says something the facts do not: a loss in a month that made money, or an amount that is not in them. */
export function unsupported(text: string, facts: unknown, netCash: number): boolean {
  if (netCash >= 0 && (OVERSPENT.test(text) || LOSS.test(text))) return true;
  const known = new Set((JSON.stringify(facts).replace(/(\d),(?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?/g) ?? []).map((n) => Math.round(Number(n))));
  return moneyIn(text).some((n) => !known.has(n));
}

/** Drop suggested actions Raqimo can't do (tax filings) or that the facts don't support. */
export function allowedAction(text: string): boolean {
  return !TAX.test(text);
}
