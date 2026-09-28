import { ReportsService } from './reports.service';
import type { SupabaseService } from '../../supabase/supabase.service';

/** SupabaseService double whose forUser().rpc returns a preset payload. */
function makeSupabase(rpc: jest.Mock) {
  return { forUser: () => ({ rpc }) } as unknown as SupabaseService;
}

describe('ReportsService.signedChange', () => {
  it('returns null when the prior period has no basis (prev == 0)', () => {
    expect(ReportsService.signedChange(500, 0)).toBeNull();
  });

  it('returns a signed positive change', () => {
    expect(ReportsService.signedChange(120, 100)).toBe(20);
  });

  it('returns a signed negative change', () => {
    expect(ReportsService.signedChange(80, 100)).toBe(-20);
  });

  it('uses the magnitude of a negative prior (e.g. net profit recovering)', () => {
    // from -100 to -50 is a +50% improvement toward zero
    expect(ReportsService.signedChange(-50, -100)).toBe(50);
  });

  it('rounds to one decimal place', () => {
    expect(ReportsService.signedChange(1, 3)).toBe(-66.7);
  });
});

describe('ReportsService.resolveHomePeriod', () => {
  it('defaults to the current calendar month with a same-length prior window', () => {
    const r = ReportsService.resolveHomePeriod();
    expect(r.kind).toBe('month');
    expect(r.from.slice(8, 10)).toBe('01'); // 1st of a month
    expect(r.granularity).toBe('day');
    // previous window starts on the 1st of a month too
    expect(r.prevFrom.slice(8, 10)).toBe('01');
    expect(r.prevTo < r.from).toBe(true);
  });

  it('unknown preset falls back to month', () => {
    expect(ReportsService.resolveHomePeriod('nonsense').kind).toBe('month');
  });

  it('30d spans 30 days with an immediately-prior 30-day window', () => {
    const r = ReportsService.resolveHomePeriod('30d');
    const span = (Date.parse(r.to) - Date.parse(r.from)) / 864e5;
    expect(span).toBe(29);
    expect(Date.parse(r.from) - Date.parse(r.prevTo)).toBe(864e5); // prevTo is the day before `from`
  });

  it('all uses a monthly granularity and an EMPTY prior window (prevFrom > prevTo)', () => {
    const r = ReportsService.resolveHomePeriod('all');
    expect(r.granularity).toBe('month');
    expect(r.prevFrom > r.prevTo).toBe(true); // empty ⇒ previous KPIs are 0 ⇒ change null
  });

  it('an explicit from/to range overrides the preset', () => {
    const r = ReportsService.resolveHomePeriod('month', '2026-01-01', '2026-01-31');
    expect(r.kind).toBe('custom');
    expect(r.from).toBe('2026-01-01');
    expect(r.to).toBe('2026-01-31');
    expect(r.prevTo).toBe('2025-12-31'); // day before the range start
  });
});

describe('ReportsService.home', () => {
  const analytics = {
    currency: 'EGP',
    current: { revenue: 40000, collected: 30000, expenses: 27500, net_profit: 2500, collection_rate: 75 },
    previous: { revenue: 38000, collected: 0, expenses: 27834, net_profit: -1000, collection_rate: 0 },
    outstanding: 10000,
    outstanding_invoice_count: 4,
    trend: [{ date: '2026-09-01', income: 1200, expense: 800 }],
  };

  it('maps the RPC payload and computes real, signed, null-aware change', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: analytics, error: null });
    const svc = new ReportsService(makeSupabase(rpc));
    const r = ReportsService.resolveHomePeriod('month');

    const out = await svc.home('jwt', 'biz-1', r);

    expect(rpc).toHaveBeenCalledWith('home_analytics', expect.objectContaining({
      p_business_id: 'biz-1', p_from: r.from, p_to: r.to, p_granularity: 'day',
    }));
    expect(out.currency_code).toBe('EGP');
    expect(out.revenue).toBe(40000);
    expect(out.revenue_change_pct).toBe(5.3); // (40000-38000)/38000
    // prior collected was 0 → no basis → chip hidden
    expect(out.collected_change_pct).toBeNull();
    expect(out.expenses_change_pct).toBe(-1.2); // (27500-27834)/27834
    expect(out.net_profit_change_pct).toBe(350); // (2500-(-1000))/1000
    expect(out.outstanding).toBe(10000);
    expect(out.outstanding_invoice_count).toBe(4);
    // trend renames the SQL `expense` column to `expenses`
    expect(out.trend).toEqual([{ date: '2026-09-01', income: 1200, expenses: 800 }]);
  });

  it('is resilient to a null previous block (change chips hidden)', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: { ...analytics, previous: null }, error: null,
    });
    const svc = new ReportsService(makeSupabase(rpc));
    const out = await svc.home('jwt', 'biz-1', ReportsService.resolveHomePeriod('month'));
    expect(out.revenue_change_pct).toBeNull();
    expect(out.net_profit_change_pct).toBeNull();
  });
});
