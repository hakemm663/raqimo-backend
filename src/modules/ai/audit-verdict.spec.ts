import { AiService } from './ai.service';
import { assessHealth, contradicts, allowedAction, overdueFacts, type HealthInput } from './audit-verdict';

/**
 * Product audit F-13: the AI summary said cash flow was "healthy … on track with
 * VAT" while EGP 2,000 had been unpaid for 111 days, and told the owner to "file
 * the Q4 VAT return". The verdict is now computed from the numbers and caps what
 * the model may say.
 */

// The exact QA business numbers from the audit (J7 Reports): this month invoiced 1,710 ·
// collected 1,710 · expenses 250 · net 1,460 · collection 100 % · EGP 2,000 owed, 111 days late.
const F13_HOME = {
  currency_code: 'EGP', period: { from: '2026-12-01', to: '2026-12-21' },
  invoiced: 1710, revenue: 1710, collected: 1710, expenses: 250, net_cash: 1460, net_profit: 1460,
  collection_rate: 100, outstanding: 2000, outstanding_invoice_count: 1,
};
const F13_AGING = [{ bucket: '90_plus', amount: '2000.00', invoice_count: 1 }];
const F13_DEBTORS = [{ customer_id: 'c1', name: 'QA – Acme Co', outstanding: '2000.00', oldest_overdue_days: 111, overdue_count: 1 }];

const input = (over: Partial<HealthInput> = {}): HealthInput => ({
  currency: 'EGP', net_cash: 1460, collected: 1710, collection_rate: 100, outstanding: 2000,
  aging: F13_AGING, debtors: F13_DEBTORS, ...over,
});

describe('assessHealth — numbers cap the verdict', () => {
  it('F-13: EGP 2,000 unpaid for 111 days is never "healthy", even with positive net cash and 100% collection', () => {
    const h = assessHealth(input());
    expect(h.verdict).toBe('at_risk'); // overdue (2,000) ≥ this month's collections (1,710)
    expect(h.reasons[0].code).toBe('long_overdue');
    expect(h.reasons[0].en).toBe('EGP 2,000 has been unpaid for 111 days (QA – Acme Co)');
    expect(h.reasons[0].ar).toContain('111 يوم');
    expect(h.overdue).toEqual({
      overdue_amount: 2000, overdue_over_30_amount: 2000, overdue_over_90_amount: 2000, oldest_overdue_days: 111,
      largest_late_debtor: { name: 'QA – Acme Co', outstanding: 2000, oldest_overdue_days: 111 },
    });
  });

  it('long-overdue money smaller than the month\'s collections needs attention, not alarm', () => {
    expect(assessHealth(input({ collected: 50_000 })).verdict).toBe('needs_attention');
  });

  it('negative net cash is at risk', () => {
    const h = assessHealth(input({ net_cash: -500, aging: [], debtors: [] }));
    expect(h.verdict).toBe('at_risk');
    expect(h.reasons[0]).toMatchObject({ code: 'negative_net_cash', en: 'You spent EGP 500 more than you collected this month' });
  });

  it('31–90 days late needs attention', () => {
    const h = assessHealth(input({ aging: [{ bucket: '31_60', amount: 900 }], debtors: [] }));
    expect(h.verdict).toBe('needs_attention');
    expect(h.reasons.map((r) => r.code)).toEqual(['late_receivables']);
  });

  it('most of what you are owed being past due needs attention', () => {
    const h = assessHealth(input({ outstanding: 1000, aging: [{ bucket: '1_30', amount: 800 }, { bucket: 'not_due', amount: 200 }], debtors: [] }));
    expect(h.reasons.map((r) => r.code)).toEqual(['overdue_share']);
  });

  it('low collection rate: <50% needs attention, <25% at risk', () => {
    expect(assessHealth(input({ aging: [], debtors: [], collection_rate: 40 })).verdict).toBe('needs_attention');
    expect(assessHealth(input({ aging: [], debtors: [], collection_rate: 10 })).verdict).toBe('at_risk');
  });

  it('a genuinely fine month is healthy', () => {
    expect(assessHealth(input({ aging: [{ bucket: 'not_due', amount: 2000 }], debtors: [] }))).toMatchObject({ verdict: 'healthy', reasons: [] });
  });

  it('worst reason leads', () => {
    const h = assessHealth(input({ net_cash: -10, collected: 1_000_000, aging: [{ bucket: '31_60', amount: 5 }], debtors: [] }));
    expect(h.reasons.map((r) => r.severity)).toEqual(['at_risk', 'needs_attention']);
  });

  it('tolerates string numbers and empty inputs', () => {
    expect(overdueFacts([], []).oldest_overdue_days).toBe(0);
    expect(assessHealth(input({ aging: [{ bucket: '90_plus', amount: 'x' as any }], debtors: [] })).reasons).toEqual([]);
  });
});

describe('contradicts / allowedAction', () => {
  it('flags upbeat words only when the verdict is not healthy, and tax talk always', () => {
    expect(contradicts('Your cash flow is healthy', 'at_risk')).toBe(true);
    expect(contradicts('وضعك المالي صحي', 'needs_attention')).toBe(true);
    expect(contradicts('Your cash flow is healthy', 'healthy')).toBe(false);
    expect(contradicts("You're on track with VAT and tax registration", 'healthy')).toBe(true);
    expect(contradicts('EGP 2,000 has been unpaid for 111 days', 'at_risk')).toBe(false);
    expect(allowedAction('File the Q4 VAT return')).toBe(false);
    expect(allowedAction('Send QA – Acme Co a payment reminder')).toBe(true);
  });
});

describe('AiService.executiveAudit — F-13 end to end', () => {
  function makeService(modelJson: unknown, enabled = true) {
    const reports = {
      home: jest.fn().mockResolvedValue(F13_HOME),
      receivablesAging: jest.fn().mockResolvedValue(F13_AGING),
      topDebtors: jest.fn().mockResolvedValue(F13_DEBTORS),
    };
    const insights = {
      insights: jest.fn().mockResolvedValue({ insights: [
        { id: 'net', title: { en: "You're on track to keep EGP 1,460", ar: 'أنت في طريقك تحتفظ بـ EGP 1,460' }, body: { en: 'x', ar: 'x' } },
        { id: 'overdue', title: { en: 'Nudge QA – Acme Co for EGP 2,000', ar: 'فكّر QA – Acme Co بـ EGP 2,000' }, body: { en: 'y', ar: 'y' } },
      ] }),
    };
    const agent = {
      ready: () => enabled, meter: jest.fn(),
      complete: jest.fn().mockResolvedValue({ content: JSON.stringify(modelJson), usage: { model: 'm', input_tokens: 1, output_tokens: 1 } }),
    };
    const svc = new AiService({} as any, reports as any, insights as any, {} as any, {} as any, { record: jest.fn() } as any, {} as any, agent as any, {} as any);
    return { svc, agent };
  }

  it('replaces the model\'s "healthy … on track with VAT" text with the computed verdict', async () => {
    const { svc, agent } = makeService({
      headline_en: 'Your cash flow is healthy', headline_ar: 'التدفق النقدي صحي',
      summary_en: "Collection rate 100%. You're on track with VAT and tax registration.", summary_ar: 'نسبة التحصيل 100%.',
      actions_en: ['File the Q4 VAT return', 'Add your tax registration number'], actions_ar: ['قدّم إقرار ضريبة القيمة المضافة', 'أضف رقم التسجيل الضريبي'],
    });
    const res: any = await svc.executiveAudit('token', 'biz-1');
    expect(res.source).toBe('fallback');
    expect(res.verdict).toBe('at_risk');
    expect(res.headline.en).toBe('EGP 2,000 has been unpaid for 111 days (QA – Acme Co)');
    const shown = JSON.stringify([res.headline, res.summary, res.actions]);
    expect(shown).not.toMatch(/healthy|on track|VAT|tax/i);
    expect(res.actions).toEqual([{ en: 'Nudge QA – Acme Co for EGP 2,000', ar: 'فكّر QA – Acme Co بـ EGP 2,000' }]);
    // the model was told the verdict and the overdue facts
    const facts = JSON.parse(agent.complete.mock.calls[0][0][1].content.replace('FACTS:\n', ''));
    expect(facts.verdict).toBe('at_risk');
    expect(facts.overdue.oldest_overdue_days).toBe(111);
    expect(agent.complete.mock.calls[0][0][0].content).toContain('FACTS.verdict is FINAL');
  });

  it('keeps model text that agrees with the verdict, minus actions Raqimo cannot do', async () => {
    const { svc } = makeService({
      headline_en: 'EGP 2,000 from QA – Acme Co is 111 days late', headline_ar: 'EGP 2,000 من QA – Acme Co متأخرة 111 يوم',
      summary_en: 'You kept EGP 1,460 this month, but this old invoice needs chasing.', summary_ar: 'احتفظت بـ EGP 1,460، بس الفاتورة دي محتاجة متابعة.',
      actions_en: ['Send QA – Acme Co a payment reminder', 'File the Q4 VAT return'], actions_ar: ['ابعت تذكير دفع', 'قدّم الإقرار'],
    });
    const res: any = await svc.executiveAudit('token', 'biz-1');
    expect(res.source).toBe('ai');
    expect(res.verdict).toBe('at_risk');
    expect(res.actions).toEqual([{ en: 'Send QA – Acme Co a payment reminder', ar: 'ابعت تذكير دفع' }]);
  });

  it('without the model, the deterministic audit leads with the overdue money', async () => {
    const { svc } = makeService({}, false);
    const res: any = await svc.executiveAudit('token', 'biz-1');
    expect(res).toMatchObject({ source: 'fallback', verdict: 'at_risk' });
    expect(res.headline.en).toContain('111 days');
    expect(res.reasons[0].code).toBe('long_overdue');
  });
});
