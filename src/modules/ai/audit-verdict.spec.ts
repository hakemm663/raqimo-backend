import { buildScopeFallback } from './audit/audit-copy';
import { BusinessAuditService } from './audit/business-audit.service';
import { assessHealth, contradicts, unsupported, allowedAction, overdueFacts, type HealthInput } from './audit-verdict';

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

describe('BusinessAuditService.executiveAudit — F-13 end to end', () => {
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
    const svc = new BusinessAuditService(reports as any, insights as any, agent as any);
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

describe('/ai/analyze cashflow fallback — burn rate alone never says "healthy"', () => {
  const facts = { forecast: { expected_total: 3000 }, burn: { burning: false }, outstanding: 2000, outstanding_invoice_count: 1 };

  it('F-13 numbers: not burning cash, but 111 days unpaid → names the problem, no "healthy"', () => {
    const health = assessHealth(input());
    const f = buildScopeFallback('cashflow', facts, 'EGP', health);
    expect(f.headline.en).toBe('EGP 2,000 has been unpaid for 111 days (QA – Acme Co)');
    expect(f.headline.ar).toContain('111 يوم');
    for (const t of [f.headline.en, f.summary.en, f.headline.ar, f.summary.ar]) expect(contradicts(t, health.verdict)).toBe(false);
    expect(f.summary.en).not.toMatch(/healthy/i);
    expect(f.summary.ar).not.toContain('صحي');
    expect(f.actions).toEqual([{ en: 'Chase overdue invoices', ar: 'تابع الفواتير المتأخرة' }]);
  });

  it('healthy verdict and not burning → may say healthy', () => {
    const health = assessHealth(input({ aging: [], debtors: [], outstanding: 0 }));
    expect(health.verdict).toBe('healthy');
    const f = buildScopeFallback('cashflow', facts, 'EGP', health);
    expect(f.summary.en).toContain('a healthy position');
    expect(f.actions).toEqual([]);
  });

  it('burning cash → runway warning, never healthy', () => {
    const health = assessHealth(input({ aging: [], debtors: [], outstanding: 0 }));
    const f = buildScopeFallback('cashflow', { ...facts, burn: { burning: true } }, 'EGP', health);
    expect(f.summary.en).toContain('watch your runway');
    expect(f.summary.en).not.toMatch(/healthy/i);
  });

  it('no verdict available → no "healthy" claim', () => {
    const f = buildScopeFallback('cashflow', facts, 'EGP');
    expect(f.summary.en).toBe("You'll collect about EGP 3,000 over the next 90 days. You collect more than you spend.");
  });
});

describe('BusinessAuditService.screenAnalysis(cashflow) — verdict end to end', () => {
  function makeService(modelJson: unknown) {
    const reports = {
      home: jest.fn().mockResolvedValue(F13_HOME),
      receivablesAging: jest.fn().mockResolvedValue(F13_AGING),
      topDebtors: jest.fn().mockResolvedValue(F13_DEBTORS),
      cashFlowForecast: jest.fn().mockResolvedValue({ expected_total: 3000 }),
      burnRate: jest.fn().mockResolvedValue({ burning: false }),
    };
    const agent = {
      ready: () => true, meter: jest.fn(),
      complete: jest.fn().mockResolvedValue({ content: JSON.stringify(modelJson), usage: { model: 'm', input_tokens: 1, output_tokens: 1 } }),
    };
    const svc = new BusinessAuditService(reports as any, { insights: jest.fn() } as any, agent as any);
    return { svc, agent };
  }

  it('a "healthy" model note on F-13 numbers falls back to the verdict note, and the model saw the verdict', async () => {
    const { svc, agent } = makeService({
      headline_en: 'Healthy cash flow', headline_ar: 'تدفق نقدي صحي',
      summary_en: 'You collect more than you spend.', summary_ar: 'بتحصّل أكتر من اللي بتصرفه.', actions_en: [], actions_ar: [],
    });
    const res: any = await svc.screenAnalysis('t', 'b', 'cashflow');
    expect(res.source).toBe('fallback');
    expect(res.verdict).toBe('at_risk');
    expect(res.headline.en).toBe('EGP 2,000 has been unpaid for 111 days (QA – Acme Co)');
    expect(JSON.stringify(res)).not.toMatch(/healthy/i);
    const call = agent.complete.mock.calls[0][0];
    expect(JSON.parse(call[1].content.replace('FACTS:\n', '')).verdict).toBe('at_risk');
    expect(call[0].content).toContain('FACTS.verdict is already decided');
  });

  it('keeps a model note that agrees with the verdict and returns the reasons', async () => {
    const { svc } = makeService({
      headline_en: 'EGP 2,000 is 111 days late', headline_ar: 'EGP 2,000 متأخرة 111 يوم',
      summary_en: 'Chase QA – Acme Co first.', summary_ar: 'تابع QA – Acme Co الأول.', actions_en: ['Call QA – Acme Co'], actions_ar: ['كلم QA – Acme Co'],
    });
    const res: any = await svc.screenAnalysis('t', 'b', 'cashflow');
    expect(res.source).toBe('ai');
    expect(res.verdict).toBe('at_risk');
    expect(res.reasons[0]).toMatchObject({ code: 'long_overdue', severity: 'at_risk' });
  });
});

describe('unsupported', () => {
  const facts = { collected: 596600, expenses: 475500, net_cash: 121100, reasons: ['EGP 300,300 is late'] };
  it('rejects a loss claim in a month that made money', () => {
    expect(unsupported('Your expenses exceed collections this month.', facts, 121100)).toBe(true);
    expect(unsupported('Your expenses exceed collections this month.', facts, -5)).toBe(false);
    // Seen live on a month that kept EGP 121,100.
    const live = 'The cash burn this month exceeds the money received, so cash flow needs close monitoring.';
    expect([unsupported(live, facts, 121100), unsupported(live, facts, -5)]).toEqual([true, false]);
    expect(unsupported('لديك عجز هذا الشهر.', facts, 121100)).toBe(true);
    expect(unsupported('Cash left is healthy and 45% of invoices are paid.', facts, 121100)).toBe(false);
  });
  it('rejects amounts that are not in the facts', () => {
    expect(unsupported('You received EGP 596,600 and EGP 300,300 is late.', facts, 121100)).toBe(false);
    expect(unsupported('You received EGP 700,000.', facts, 121100)).toBe(true);
  });
});
