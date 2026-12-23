import { assessHealth, contradicts, type Reason, type Verdict } from '../audit-verdict';

/** The words of the audit when no model is used: every sentence is built from Postgres numbers. No I/O. */

/** Whole-currency money, e.g. "EGP 7,120". */
export function money(n: number, currency: string): string {
  return `${currency} ${Math.round(Number(n ?? 0)).toLocaleString('en-US')}`;
}

/**
 * True when the business has no financial footprint yet — no invoices, nothing
 * collected, no expenses, nothing outstanding (or the payload is missing). This
 * is the brand-new user on day one.
 */
export function isEmptyHome(home: any): boolean {
  if (!home) return true;
  const zero = (v: unknown) => !Number(v ?? 0);
  return zero(home.revenue) && zero(home.collected) && zero(home.expenses) && zero(home.outstanding);
}

/**
 * Warm first-run audit for a business with no data yet — bilingual, no model
 * call. Guides the owner to their first action instead of showing empty zeros.
 */
export function buildWelcome() {
  return {
    headline: {
      en: 'Welcome to Raqimo 👋',
      ar: 'أهلاً بيك في رقيمو 👋',
    },
    summary: {
      en: "Add your first invoice or expense and I'll start tracking your money — what you billed, what you collected, and who still owes you.",
      ar: 'ابدأ بأول فاتورة أو مصروف وأنا هبدأ أتابع فلوسك — اللي فوترته، اللي حصّلته، ومين لسه عليه فلوس.',
    },
    actions: [
      { en: 'Create your first invoice', ar: 'اعمل أول فاتورة' },
      { en: 'Record an expense', ar: 'سجّل أول مصروف' },
      { en: 'Add a customer', ar: 'ضيف عميل' },
    ],
  };
}

/** Deterministic audit built purely from computed figures + insights. */
export function buildAuditFallback(home: any, insights: any[], currency: string, health?: { verdict: Verdict; reasons: Reason[] }) {
  const money = (n: number) => `${currency} ${Math.round(Number(n ?? 0)).toLocaleString('en-US')}`;
  // net_cash is canonical; net_profit kept as a back-compat alias on the payload.
  const net = Number(home?.net_cash ?? home?.net_profit ?? 0);
  // collection_rate is null when there is no collectible basis — don't say "0%".
  const rate: number | null = home?.collection_rate ?? null;
  const healthy = net >= 0;
  // The most serious computed reason leads; otherwise the month's net cash.
  const top = health?.reasons[0];
  const headline = top ? { en: top.en, ar: top.ar } : {
    en: healthy ? `You kept ${money(net)} this month` : `You spent ${money(-net)} more than you kept`,
    ar: healthy ? `احتفظت بـ ${money(net)} الشهر ده` : `صرفت ${money(-net)} أكتر مما احتفظت`,
  };
  const owedEn = home ? `you're owed ${money(home.outstanding)} across ${home.outstanding_invoice_count} invoice(s)` : '';
  const owedAr = home ? `مستحقلك ${money(home.outstanding)} على ${home.outstanding_invoice_count} فاتورة` : '';
  const summary = rate == null
    ? {
        en: owedEn ? `${owedEn.charAt(0).toUpperCase()}${owedEn.slice(1)}.` : 'No billing activity to summarise yet.',
        ar: owedAr ? `${owedAr}.` : 'لا يوجد نشاط فوترة لعرضه بعد.',
      }
    : {
        en: `${rate}% of this month's invoices are paid so far${owedEn ? `, and ${owedEn}` : ''}.`,
        ar: `${rate}% من فواتير الشهر ده اتدفعت${owedAr ? `، و${owedAr}` : ''}.`,
      };
  const actions = insights
    .map((i: any) => ({ en: i.title.en, ar: i.title.ar }))
    .filter((a: { en: string; ar: string }) => !health || (!contradicts(a.en, health.verdict) && !contradicts(a.ar, health.verdict)))
    .slice(0, 3);
  return { headline, summary, actions };
}

/** Per-scope system prompt. Numbers stay verbatim from FACTS. */
export function scopeSystem(scope: string, currency: string): string {
  const focus: Record<string, string> = {
    customers: 'Focus on who owes the most, who is oldest-overdue to chase first, and the best customers to nurture.',
    expenses: 'Focus on where the money went, the biggest category, and any spending that jumped vs last period.',
    cashflow: 'Focus on money expected in the next 90 days, whether they are burning cash, and runway. FACTS.verdict is already decided from the numbers: never call the position healthy, fine or strong unless verdict is "healthy"; when it is not, lead with the first of verdict_reasons.',
    invoices: 'Focus on how much is billed vs collected, what is still outstanding, and the overdue aging.',
  };
  return [
    'You are the CFO of a small business, writing a short plain-language note for the owner on ONE screen of Raqimo.',
    'The owner knows nothing about accounting. No jargon. Warm, sharp, direct.',
    focus[scope] ?? '',
    'RULES (non-negotiable):',
    '1. Every figure you mention must come VERBATIM from the FACTS block. Never compute, estimate, or invent a number.',
    '2. A null/absent value means "no data" — do not describe it.',
    '3. Return ONLY a JSON object with these keys, each a plain string:',
    '   { "headline_en","headline_ar","summary_en","summary_ar","actions_en":[up to 3 short imperative steps],"actions_ar":[same in Arabic] }',
    '4. headline: one punchy line. summary: 2–3 sentences. Mirror EN and AR meaning.',
    `Currency is ${currency}. Format money plainly, e.g. "${currency} 7,120".`,
  ].join('\n');
}

/** Warm first-run copy per screen, bilingual. No model call. */
export function buildScopeWelcome(scope: string) {
  const w: Record<string, { headline: any; summary: any; actions: any[] }> = {
    customers: {
      headline: { en: 'No customers yet', ar: 'لسه مفيش عملاء' },
      summary: {
        en: "Add your customers and start invoicing — I'll show you who brings in the most and who owes you.",
        ar: 'ضيف عملاءك وابدأ تفوترلهم — وأنا هوريك مين بيجيبلك أكتر ومين عليه فلوس.',
      },
      actions: [{ en: 'Add a customer', ar: 'ضيف عميل' }, { en: 'Create an invoice', ar: 'اعمل فاتورة' }],
    },
    expenses: {
      headline: { en: 'No expenses recorded', ar: 'لسه مفيش مصروفات' },
      summary: {
        en: "Record what you spend and I'll break it down by category and flag anything unusual.",
        ar: 'سجّل مصروفاتك وأنا هقسّمهالك حسب النوع وأنبهك لأي حاجة غير طبيعية.',
      },
      actions: [{ en: 'Record an expense', ar: 'سجّل مصروف' }],
    },
    cashflow: {
      headline: { en: 'Nothing to forecast yet', ar: 'لسه مفيش حاجة نتوقعها' },
      summary: {
        en: "Once you send invoices, I'll show what's coming in over the next 90 days and whether you're on solid ground.",
        ar: 'أول ما تبعت فواتير، هوريك اللي جاي في الـ90 يوم الجاية وهل وضعك مستقر.',
      },
      actions: [{ en: 'Create an invoice', ar: 'اعمل فاتورة' }],
    },
    invoices: {
      headline: { en: 'No invoices yet', ar: 'لسه مفيش فواتير' },
      summary: {
        en: "Create your first invoice and I'll track what you billed, what you collected, and what's overdue.",
        ar: 'اعمل أول فاتورة وأنا هتابع اللي فوترته، اللي حصّلته، واللي متأخر.',
      },
      actions: [{ en: 'Create your first invoice', ar: 'اعمل أول فاتورة' }],
    },
  };
  return w[scope] ?? w.invoices;
}

/** Deterministic per-scope note from the computed facts (model-off / fallback). */
export function buildScopeFallback(scope: string, facts: any, currency: string, health?: ReturnType<typeof assessHealth>) {
  const m = (n: number) => money(n, currency);

  if (scope === 'customers') {
    const debtor = (facts.top_debtors ?? [])[0];
    const best = (facts.top_customers ?? [])[0];
    const headline = debtor
      ? { en: `${debtor.name} owes you ${m(debtor.outstanding)}`, ar: `${debtor.name} عليه ${m(debtor.outstanding)}` }
      : { en: 'Your customers at a glance', ar: 'عملاؤك في لمحة' };
    const summary = {
      en: `${best ? `${best.name} is your top customer at ${m(best.invoiced)} billed. ` : ''}${debtor ? `${debtor.name} has the biggest open balance${debtor.oldest_overdue_days > 0 ? ` (${debtor.oldest_overdue_days} days overdue)` : ''} — nudge them first.` : 'No open balances to chase right now.'}`,
      ar: `${best ? `${best.name} أكبر عميل بإجمالي ${m(best.invoiced)}. ` : ''}${debtor ? `${debtor.name} عليه أكبر رصيد مفتوح${debtor.oldest_overdue_days > 0 ? ` (متأخر ${debtor.oldest_overdue_days} يوم)` : ''} — تابعه الأول.` : 'مفيش أرصدة مفتوحة دلوقتي.'}`,
    };
    const actions = debtor ? [{ en: `Send ${debtor.name} a reminder`, ar: `ابعت تذكير لـ ${debtor.name}` }] : [];
    return { headline, summary, actions };
  }

  if (scope === 'expenses') {
    const cats = [...(facts.by_category ?? [])].sort((a: any, b: any) => Number(b.amount) - Number(a.amount));
    const top = cats[0];
    const total = cats.reduce((s: number, c: any) => s + Number(c.amount ?? 0), 0);
    return {
      headline: { en: `You spent ${m(total)}`, ar: `صرفت ${m(total)}` },
      summary: {
        en: top ? `Most of it — ${m(top.amount)} — went to ${top.category}.` : 'No category breakdown available.',
        ar: top ? `أغلبها — ${m(top.amount)} — راح في ${top.category}.` : 'مفيش تفصيل حسب النوع.',
      },
      actions: [{ en: 'Review your spending', ar: 'راجع مصروفاتك' }],
    };
  }

  if (scope === 'cashflow') {
    const f = facts.forecast, burn = facts.burn;
    const top = health?.reasons[0];
    const healthy = !!health && health.verdict === 'healthy';
    // Burn rate alone never earns "healthy": the verdict (net cash, overdue age, collection rate) must agree.
    const position = burn?.burning
      ? { en: "You're spending more than you collect — watch your runway.", ar: 'بتصرف أكتر من اللي بتحصّله — خلي بالك.' }
      : healthy
        ? { en: 'You collect more than you spend — a healthy position.', ar: 'بتحصّل أكتر من اللي بتصرفه — وضع صحي.' }
        : { en: 'You collect more than you spend.', ar: 'بتحصّل أكتر من اللي بتصرفه.' };
    // The headline names the biggest problem when there is one.
    const headline = top
      ? { en: top.en, ar: top.ar }
      : f ? { en: `${m(f.expected_total)} coming in`, ar: `${m(f.expected_total)} جاية إليك` } : { en: 'Your cash flow', ar: 'التدفق النقدي' };
    return {
      headline,
      summary: {
        en: `${f ? `You'll collect about ${m(f.expected_total)} over the next 90 days. ` : ''}${position.en}`,
        ar: `${f ? `متوقع تحصّل حوالي ${m(f.expected_total)} خلال 90 يوم. ` : ''}${position.ar}`,
      },
      actions: health && health.overdue.overdue_amount > 0 ? [{ en: 'Chase overdue invoices', ar: 'تابع الفواتير المتأخرة' }] : [],
    };
  }

  // invoices
  const outstanding = Number(facts.outstanding ?? 0);
  // collection_rate is null when there's no collectible basis — omit the % then.
  const ratePart = facts.collection_rate == null ? '' : ` (${Math.round(Number(facts.collection_rate))}%)`;
  return {
    headline: { en: `You've billed ${m(facts.revenue)}`, ar: `فوترت ${m(facts.revenue)}` },
    summary: {
      en: `You've collected ${m(facts.collected)}${ratePart}. ${outstanding > 0 ? `${m(outstanding)} is still outstanding across ${facts.outstanding_invoice_count} invoice(s).` : 'Everything is collected.'}`,
      ar: `حصّلت ${m(facts.collected)}${ratePart}. ${outstanding > 0 ? `لسه ${m(outstanding)} مستحق على ${facts.outstanding_invoice_count} فاتورة.` : 'كل حاجة اتحصّلت.'}`,
    },
    actions: outstanding > 0 ? [{ en: 'Chase outstanding invoices', ar: 'تابع الفواتير المستحقة' }] : [],
  };
}
