import type { Bilingual } from '../ai/insights/insights.types';

/**
 * Decisions: the report an owner acts on. Each one names a problem the numbers prove, the
 * money behind it, and the one thing to do next. Pure: same numbers, same decisions, no
 * model involved, so it can never say something the data does not.
 */
export type DecisionCode =
  | 'collect_overdue' | 'spent_more' | 'cash_gap' | 'restock_seller' | 'low_margin' | 'cost_jump' | 'one_customer' | 'missing_cost';
export type Decision = {
  code: DecisionCode; severity: 'high' | 'medium' | 'low';
  /** Money at stake, in the business currency. What it means is in `amountMeans`. */
  amount: number; amountMeans: Bilingual;
  title: Bilingual; why: Bilingual; action: Bilingual;
  to: { section: string; id?: string };
};
export type ProductLine = {
  id: string | null; name: string; quantity: number; revenue: number;
  /** null when no cost is recorded: we do not guess a profit. */
  profit: number | null; marginPct: number | null; stock: number | null; reorderLevel: number;
};
export type DecisionInput = {
  currency: string; periodName: Bilingual;
  net: number; invoiced: number; expenses: number;
  overdue: number; debtors: { id: string; name: string; outstanding: number; oldestOverdueDays: number }[];
  customers: { id: string; name: string; invoiced: number }[];
  products: ProductLine[];
  costs: { category: string; amount: number }[]; previousCosts: { category: string; amount: number }[] | null;
  /** Next 90 days: what open invoices should bring in, and what three average months cost. */
  next90: { expected: number; costs: number } | null;
};
export const RULES = { LOW_MARGIN: 15, TARGET_MARGIN: 20, COST_JUMP: 0.3, COST_SHARE: 0.05, ONE_CUSTOMER: 0.35 } as const;

const RANK = { high: 3, medium: 2, low: 1 } as const;
export const moneyText = (n: number, currency: string) => `${currency} ${Math.round(n).toLocaleString('en-US')}`;

export function decide(i: DecisionInput): Decision[] {
  const m = (n: number) => moneyText(n, i.currency);
  const out: Decision[] = [];
  const P = i.periodName;

  if (i.overdue > 0) {
    const late = i.debtors.filter((d) => d.oldestOverdueDays > 0).sort((a, b) => b.outstanding - a.outstanding)[0];
    out.push({
      code: 'collect_overdue', severity: 'high', amount: i.overdue,
      amountMeans: { en: 'you can collect', ar: 'يمكنك تحصيلها' },
      title: { en: `Collect ${m(i.overdue)} that is already late`, ar: `حصّل ${m(i.overdue)} فات موعدها` },
      why: late
        ? { en: `Start with ${late.name}: owes ${m(late.outstanding)}, ${late.oldestOverdueDays} ${late.oldestOverdueDays === 1 ? 'day' : 'days'} late.`, ar: `ابدأ بـ ${late.name}: عليه ${m(late.outstanding)}، متأخر ${late.oldestOverdueDays} يوم.` }
        : { en: 'These invoices passed their due date.', ar: 'هذه الفواتير تجاوزت تاريخ استحقاقها.' },
      action: { en: 'Send reminders', ar: 'أرسل تذكيرًا' }, to: { section: 'invoices' },
    });
  }
  if (i.net < 0) {
    const top = [...i.costs].sort((a, b) => b.amount - a.amount)[0];
    out.push({
      code: 'spent_more', severity: 'high', amount: -i.net, amountMeans: { en: 'spent above what came in', ar: 'صُرفت فوق ما دخل' },
      title: { en: `You spent ${m(-i.net)} more than you received`, ar: `صرفت ${m(-i.net)} أكثر مما استلمت` },
      why: top ? { en: `Biggest cost ${P.en}: ${top.category}, ${m(top.amount)}.`, ar: `أكبر تكلفة ${P.ar}: ${top.category}، ${m(top.amount)}.` } : { en: 'Costs are above money received.', ar: 'التكاليف أعلى من المبالغ المستلمة.' },
      action: { en: 'Review costs', ar: 'راجع التكاليف' }, to: { section: 'expenses' },
    });
  }
  if (i.next90 && i.next90.costs > 0 && i.next90.expected < i.next90.costs) {
    const gap = i.next90.costs - i.next90.expected;
    out.push({
      code: 'cash_gap', severity: 'medium', amount: gap, amountMeans: { en: 'to cover in 90 days', ar: 'تحتاج تغطيتها خلال ٩٠ يومًا' },
      title: { en: `Plan ${m(gap)} for the next 90 days`, ar: `دبّر ${m(gap)} للـ ٩٠ يومًا القادمة` },
      why: { en: `Before new sales: open invoices should bring ${m(i.next90.expected)}, and three months usually cost ${m(i.next90.costs)}.`, ar: `قبل أي مبيعات جديدة: الفواتير المفتوحة تُدخل ${m(i.next90.expected)}، وثلاثة أشهر تكلف عادة ${m(i.next90.costs)}.` },
      action: { en: 'Send new invoices', ar: 'أصدر فواتير جديدة' }, to: { section: 'new-invoice' },
    });
  }
  for (const p of i.products.filter((x) => x.stock != null && x.stock <= x.reorderLevel && x.revenue > 0).sort((a, b) => b.revenue - a.revenue).slice(0, 2)) {
    out.push({
      code: 'restock_seller', severity: p.stock! <= 0 ? 'high' : 'medium', amount: p.revenue, amountMeans: { en: `sold ${P.en}`, ar: `مبيعات ${P.ar}` },
      title: p.stock! <= 0 ? { en: `${p.name} sells, but you have none left`, ar: `${p.name} مطلوب لكن المخزون نفد` } : { en: `${p.name} is running out`, ar: `${p.name} يوشك على النفاد` },
      why: { en: `${p.stock} left, reorder level ${p.reorderLevel}.`, ar: `المتبقي ${p.stock}، حد إعادة الطلب ${p.reorderLevel}.` },
      action: { en: 'Restock', ar: 'أعد التخزين' }, to: { section: 'ops-inventory' },
    });
  }
  for (const p of i.products.filter((x) => x.marginPct != null && x.marginPct < RULES.LOW_MARGIN && x.revenue > 0).sort((a, b) => b.revenue - a.revenue).slice(0, 2)) {
    // Price that would leave the target margin at the same cost, applied to what was sold.
    const cost = p.revenue - p.profit!;
    const gain = cost / (1 - RULES.TARGET_MARGIN / 100) - p.revenue;
    out.push({
      code: 'low_margin', severity: p.marginPct! < 0 ? 'high' : 'medium', amount: gain, amountMeans: { en: 'more profit at a 20% margin', ar: 'ربح إضافي عند هامش ٢٠٪' },
      title: p.marginPct! < 0 ? { en: `You lose money on ${p.name}`, ar: `تخسر في ${p.name}` } : { en: `${p.name} earns only ${Math.round(p.marginPct!)}%`, ar: `${p.name} يربح ${Math.round(p.marginPct!)}٪ فقط` },
      why: { en: `Sold ${m(p.revenue)}, cost ${m(cost)}.`, ar: `بيع بـ ${m(p.revenue)} وتكلفته ${m(cost)}.` },
      action: { en: 'Change the price', ar: 'عدّل السعر' }, to: { section: 'products', id: p.id ?? undefined },
    });
  }
  if (i.previousCosts) {
    const before = new Map(i.previousCosts.map((c) => [c.category, c.amount]));
    const jump = i.costs.map((c) => ({ ...c, was: before.get(c.category) ?? 0 }))
      .filter((c) => c.was > 0 && c.amount > c.was * (1 + RULES.COST_JUMP) && c.amount - c.was > i.expenses * RULES.COST_SHARE)
      .sort((a, b) => b.amount - b.was - (a.amount - a.was))[0];
    if (jump) {
      out.push({
        code: 'cost_jump', severity: 'medium', amount: jump.amount - jump.was, amountMeans: { en: 'more than the period before', ar: 'أكثر من الفترة السابقة' },
        title: { en: `${jump.category} went up ${Math.round((jump.amount / jump.was - 1) * 100)}%`, ar: `${jump.category} زاد ${Math.round((jump.amount / jump.was - 1) * 100)}٪` },
        why: { en: `${m(jump.amount)} now, ${m(jump.was)} before.`, ar: `${m(jump.amount)} الآن، و${m(jump.was)} قبلها.` },
        action: { en: 'See these costs', ar: 'اعرض هذه التكاليف' }, to: { section: 'expenses' },
      });
    }
  }
  const best = [...i.customers].sort((a, b) => b.invoiced - a.invoiced)[0];
  if (best && i.customers.length > 1 && i.invoiced > 0 && best.invoiced / i.invoiced >= RULES.ONE_CUSTOMER) {
    const share = Math.round((best.invoiced / i.invoiced) * 100);
    out.push({
      code: 'one_customer', severity: 'low', amount: best.invoiced, amountMeans: { en: 'from one customer', ar: 'من عميل واحد' },
      title: { en: `${share}% of sales come from ${best.name}`, ar: `${share}٪ من المبيعات من ${best.name}` },
      why: { en: 'If they pause, a large part of your income pauses with them.', ar: 'إذا توقف، يتوقف معه جزء كبير من دخلك.' },
      action: { en: 'Find more buyers', ar: 'ابحث عن مشترين آخرين' }, to: { section: 'crm-leads' },
    });
  }
  const unknown = i.products.filter((p) => p.profit == null && p.revenue > 0);
  if (unknown.length) {
    const sum = unknown.reduce((s, p) => s + p.revenue, 0);
    out.push({
      code: 'missing_cost', severity: 'low', amount: sum, amountMeans: { en: 'sold with no cost recorded', ar: 'مبيعات بدون تكلفة مسجلة' },
      title: { en: `Add the cost of ${unknown.length === 1 ? unknown[0].name : `${unknown.length} products`}`, ar: `أضف تكلفة ${unknown.length === 1 ? unknown[0].name : `${unknown.length} منتجات`}` },
      why: { en: 'Without it Raqimo cannot tell you if they make money.', ar: 'بدونها لا يستطيع رقيمو معرفة إن كانت تحقق ربحًا.' },
      action: { en: 'Add costs', ar: 'أضف التكاليف' }, to: { section: 'products' },
    });
  }
  return out.sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.amount - a.amount).slice(0, 6);
}
