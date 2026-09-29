import { buildInsights, THRESHOLDS } from './insights.engine';
import { InsightsSnapshot } from './insights.types';

const base: InsightsSnapshot = { currency: 'EGP', today: '2026-08-15' }; // Aug: not a VAT month

const find = (snap: Partial<InsightsSnapshot>, id: string, limit = 20) =>
  buildInsights({ ...base, ...snap }, { limit }).find((i) => i.id === id);

describe('insights engine — empty / calm state', () => {
  it('returns [] when there is nothing useful to say', () => {
    expect(buildInsights(base)).toEqual([]);
  });

  it('returns [] for a brand-new account with a complete profile and no data', () => {
    const out = buildInsights({ ...base, setup: { percent: 100, missing: [] } });
    expect(out).toEqual([]);
  });
});

describe('insights engine — overdue invoices', () => {
  it('fires with the total to chase and marks 90+ as urgent', () => {
    const i = find({
      aging: [
        { bucket: 'not_due', amount: 5000, invoice_count: 2 },
        { bucket: '1_30', amount: 2000, invoice_count: 1 },
        { bucket: '90_plus', amount: 5120, invoice_count: 2 },
      ],
    }, 'overdue_invoices');
    expect(i).toBeDefined();
    expect(i!.tone).toBe('urgent');
    expect(i!.severity).toBe('high');
    expect(i!.metric.value).toBe(7120); // 2000 + 5120, excludes not_due
    expect(i!.title.en).toContain('3 invoices');
    expect(i!.body.en).toContain('EGP 7,120');
    expect(i!.body.ar).toContain('7,120 EGP');
  });

  it('stays warning (not urgent) when nothing is 90+ overdue', () => {
    const i = find({ aging: [{ bucket: '1_30', amount: 1000, invoice_count: 1 }] }, 'overdue_invoices');
    expect(i!.tone).toBe('warning');
  });

  it('does not fire when only not-due / no-due-date balances exist', () => {
    expect(find({ aging: [{ bucket: 'not_due', amount: 900, invoice_count: 1 }] }, 'overdue_invoices')).toBeUndefined();
  });
});

describe('insights engine — top debtor', () => {
  it('picks the biggest open balance and names the oldest-overdue days', () => {
    const i = find({
      debtors: [
        { customer_id: 'c1', name: 'Ali', outstanding: 1000, oldest_overdue_days: 10, overdue_count: 1 },
        { customer_id: 'c2', name: 'Fatma', outstanding: 7120, oldest_overdue_days: 95, overdue_count: 2 },
      ],
    }, 'top_debtor');
    expect(i!.title.en).toContain('Fatma');
    expect(i!.action).toEqual({ type: 'customer', target_id: 'c2' });
    expect(i!.tone).toBe('urgent'); // 95 days ≥ 90
    expect(i!.body.en).toContain('95 days overdue');
    expect(i!.metric.value).toBe(7120);
  });

  it('ignores customers with no open balance', () => {
    expect(find({ debtors: [{ customer_id: 'c1', name: 'Ali', outstanding: 0, oldest_overdue_days: 0, overdue_count: 0 }] }, 'top_debtor')).toBeUndefined();
  });
});

describe('insights engine — low collection', () => {
  it('fires below the 70% threshold with the amount still to chase', () => {
    const i = find({
      current: { revenue: 40000, collected: 24000, expenses: 0, net_profit: 24000, collection_rate: 60 },
    }, 'low_collection');
    expect(i!.metric.value).toBe(16000);
    expect(i!.body.en).toContain('EGP 16,000');
    expect(i!.title.en).toContain('60%');
  });

  it('does not fire at or above the threshold', () => {
    expect(find({
      current: { revenue: 40000, collected: 30000, expenses: 0, net_profit: 30000, collection_rate: THRESHOLDS.lowCollectionRatePct },
    }, 'low_collection')).toBeUndefined();
  });
});

describe('insights engine — cash burn', () => {
  it('is urgent when runway is below 3 months and mentions it', () => {
    const i = find({ burn: { burning: true, monthly_burn: 5000, runway_months: 2 } }, 'cash_burn');
    expect(i!.tone).toBe('urgent');
    expect(i!.body.en).toContain('2 months of runway');
    expect(i!.body.en).toContain('EGP 5,000');
  });

  it('is a warning with no runway line when runway is healthy', () => {
    const i = find({ burn: { burning: true, monthly_burn: 5000, runway_months: 12 } }, 'cash_burn');
    expect(i!.tone).toBe('warning');
    expect(i!.body.en).not.toContain('runway');
  });

  it('does not fire when the business is not burning', () => {
    expect(find({ burn: { burning: false, monthly_burn: 0, runway_months: null } }, 'cash_burn')).toBeUndefined();
  });
});

describe('insights engine — spend spike', () => {
  it('fires when spending is up >25% and names the top category', () => {
    const i = find({
      current: { revenue: 0, collected: 0, expenses: 15000, net_profit: -15000, collection_rate: 0 },
      previous: { revenue: 0, collected: 0, expenses: 10000, net_profit: -10000, collection_rate: 0 },
      expensesByCategory: [{ category: 'marketing', amount: 9000 }, { category: 'rent', amount: 6000 }],
    }, 'spend_spike');
    expect(i!.title.en).toContain('50%');
    expect(i!.body.en).toContain('marketing');
    expect(i!.body.ar).toContain('التسويق');
  });

  it('is suppressed while the business is burning (cash_burn already covers spend)', () => {
    expect(find({
      current: { revenue: 0, collected: 0, expenses: 15000, net_profit: -15000, collection_rate: 0 },
      previous: { revenue: 0, collected: 0, expenses: 10000, net_profit: -10000, collection_rate: 0 },
      burn: { burning: true, monthly_burn: 5000, runway_months: 4 },
    }, 'spend_spike')).toBeUndefined();
  });
});

describe('insights engine — VAT reminder', () => {
  it('fires only in an Egyptian filing month (Mar/Jun/Sep/Dec)', () => {
    expect(find({}, 'vat_reminder')).toBeUndefined(); // base today is August
    const sep = buildInsights({ currency: 'EGP', today: '2026-09-15' }, { limit: 20 }).find((i) => i.id === 'vat_reminder');
    expect(sep).toBeDefined();
    expect(sep!.title.en).toContain('Q3');
  });
});

describe('insights engine — setup gap & positive states', () => {
  it('surfaces the next setup step with a profile deep-link', () => {
    const i = find({
      setup: { percent: 62, missing: [{ key: 'logo', labelEn: 'Upload your logo', labelAr: 'أضف شعار نشاطك' }] },
    }, 'setup_gap');
    expect(i!.action).toEqual({ type: 'profile', target_id: 'logo' });
    expect(i!.body.en).toContain('Upload your logo');
  });

  it('celebrates positive net profit and reports growth vs prior period', () => {
    const i = find({
      current: { revenue: 40000, collected: 30000, expenses: 20000, net_profit: 10000, collection_rate: 75 },
      previous: { revenue: 0, collected: 0, expenses: 0, net_profit: 5000, collection_rate: 0 },
    }, 'net_positive');
    expect(i!.tone).toBe('positive');
    expect(i!.body.en).toContain('100%'); // 10000 vs 5000
  });
});

describe('insights engine — ranking & cap', () => {
  const busy: Partial<InsightsSnapshot> = {
    aging: [{ bucket: '90_plus', amount: 9000, invoice_count: 3 }],
    debtors: [{ customer_id: 'c2', name: 'Fatma', outstanding: 7120, oldest_overdue_days: 95, overdue_count: 2 }],
    current: { revenue: 40000, collected: 20000, expenses: 30000, net_profit: -10000, collection_rate: 50 },
    setup: { percent: 80, missing: [{ key: 'logo', labelEn: 'Upload your logo', labelAr: 'أضف شعار' }] },
  };

  it('ranks urgent/high-impact first and caps at the limit', () => {
    const out = buildInsights({ ...base, ...busy }, { limit: 2 });
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe('overdue_invoices'); // tier 5
    expect(out[1].id).toBe('top_debtor');       // tier 4
  });

  it('defaults to 3 insights when no limit is given', () => {
    expect(buildInsights({ ...base, ...busy }).length).toBe(3);
  });
});
