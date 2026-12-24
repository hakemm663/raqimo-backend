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

  it('today compares with the same weekday last week', () => {
    const r = ReportsService.resolveHomePeriod('today');
    expect([r.kind, r.from === r.to, r.prevFrom === r.prevTo]).toEqual(['today', true, true]);
    expect(Date.parse(r.from) - Date.parse(r.prevFrom)).toBe(7 * 864e5);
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

/**
 * Number-consistency contract (docs/METRICS.md §0, §6).
 *
 * financialContext() MUST embed the same KPI values as home() for the
 * current-month window. Before this fix, it called business_summary which
 * could use a different formula. After the fix, it calls home() (home_analytics
 * RPC) so the AI and the Home screen always agree.
 */
describe('ReportsService.financialContext — canonical number consistency', () => {
  /** A fully-chainable Supabase query proxy: every builder method (select, eq,
   *  gte, lte, order, limit, range, not, maybeSingle, single) returns either
   *  `this` (for chaining) or resolves to `{ data: [], error: null }`. */
  function makeChain(finalValue: unknown = { data: [], error: null }) {
    const proxy: any = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'then') {
          const p = Promise.resolve(finalValue);
          return p.then.bind(p);
        }
        if (['maybeSingle', 'single'].includes(prop as string)) return () => Promise.resolve(finalValue);
        return () => proxy;
      },
    });
    return proxy;
  }

  /** Build a Supabase double where rpc('home_analytics') returns the given payload and
   *  every other rpc / from(...) call returns a safe empty value. */
  function makeConsistencySupabase(homePayload: unknown) {
    const rpc = jest.fn().mockImplementation((fn: string) => {
      if (fn === 'home_analytics') return Promise.resolve({ data: homePayload, error: null });
      // All other RPCs return an empty safe value so financialContext completes.
      return Promise.resolve({ data: null, error: null });
    });
    // from() returns a chainable proxy that resolves to { data: [], error: null }.
    const from = jest.fn().mockReturnValue(makeChain({ data: [], error: null }));
    return { forUser: () => ({ rpc, from }) } as unknown as import('../../supabase/supabase.service').SupabaseService;
  }

  it('normal month: thisMonthToDate carries the same invoiced/collected/net_cash as home()', async () => {
    const homePayload = {
      currency: 'EGP',
      current:  { invoiced: 40_000, collected: 30_000, expenses: 5_000, net_cash: 25_000, collection_rate: 75, invoice_count: 8, other_currency_invoice_count: 0 },
      previous: { invoiced: 38_000, collected: 28_000, expenses: 4_000, net_cash: 24_000, collection_rate: 70 },
      outstanding: 10_000,
      outstanding_invoice_count: 2,
      trend: [],
    };
    const svc = new ReportsService(makeConsistencySupabase(homePayload));
    const r = ReportsService.resolveHomePeriod('month');
    const [homeResult, ctx] = await Promise.all([
      svc.home('jwt', 'biz-1', r),
      svc.financialContext('jwt', 'biz-1', { from: r.from, to: r.to }),
    ]);

    // The AI context's current-month block must equal the home screen values.
    const ctxMonth = ctx.thisMonthToDate as any;
    expect(ctxMonth.invoiced).toBe(homeResult.invoiced);
    expect(ctxMonth.collected).toBe(homeResult.collected);
    expect(ctxMonth.net_cash).toBe(homeResult.net_cash);
    expect(ctxMonth.collection_rate).toBe(homeResult.collection_rate);
    expect(ctxMonth.outstanding).toBe(homeResult.outstanding);
  });

  it('contradiction case: invoiced=0, collected>0 → net_cash>0, collection_rate=null (never 0%)', async () => {
    // A month with payments on prior-month invoices but no new invoices issued.
    const homePayload = {
      currency: 'EGP',
      current:  { invoiced: 0, collected: 4_560, expenses: 0, net_cash: 4_560, collection_rate: null, invoice_count: 0, other_currency_invoice_count: 0 },
      previous: { invoiced: 12_000, collected: 0, expenses: 0, net_cash: 0, collection_rate: 0 },
      outstanding: 12_000,
      outstanding_invoice_count: 3,
      trend: [],
    };
    const svc = new ReportsService(makeConsistencySupabase(homePayload));
    const r = ReportsService.resolveHomePeriod('month');
    const [homeResult, ctx] = await Promise.all([
      svc.home('jwt', 'biz-2', r),
      svc.financialContext('jwt', 'biz-2', { from: r.from, to: r.to }),
    ]);

    // invoiced=0 (nothing issued), collected=4560 (cash arrived), net_cash=4560
    expect(homeResult.invoiced).toBe(0);
    expect(homeResult.collected).toBe(4_560);
    expect(homeResult.net_cash).toBe(4_560);
    // collection_rate must be NULL — there is no collectible basis (no invoices issued)
    expect(homeResult.collection_rate).toBeNull();

    // AI context must agree with home exactly
    const ctxMonth = ctx.thisMonthToDate as any;
    expect(ctxMonth.invoiced).toBe(0);
    expect(ctxMonth.collected).toBe(4_560);
    expect(ctxMonth.net_cash).toBe(4_560);
    // null, never 0%
    expect(ctxMonth.collection_rate).toBeNull();
  });
});

describe('ReportsService.profitLoss', () => {
  it('calls the profit_loss RPC and returns the result', async () => {
    const payload = {
      period: { from: '2026-12-01', to: '2026-12-31' },
      currency: 'EGP',
      revenue: { gross: 3000, discounts: 300, net: 2700, vat_collected: 378, invoice_count: 3 },
      expenses: { total: 1500, by_category: [{ category: 'Rent', amount: 1000, share: 66.7 }] },
      operating_profit: 1200,
      net_cash_flow: 1200,
    };
    const rpc = jest.fn().mockResolvedValue({ data: payload, error: null });
    const svc = new ReportsService(makeSupabase(rpc));

    const out = await svc.profitLoss('tok', 'biz-1', { from: '2026-12-01', to: '2026-12-31' });

    expect(rpc).toHaveBeenCalledWith('profit_loss', {
      p_business_id: 'biz-1', p_from: '2026-12-01', p_to: '2026-12-31',
    });
    expect(out).toEqual(payload);
  });
});

describe('ReportsService.etaReadiness', () => {
  it('calls the eta_readiness RPC and returns the result', async () => {
    const payload = {
      ready: true,
      missing_fields: [],
      invoice_stats: { total: 10, with_vat: 10, with_buyer_tax: 5, currency_egp: 10 },
    };
    const rpc = jest.fn().mockResolvedValue({ data: payload, error: null });
    const svc = new ReportsService(makeSupabase(rpc));

    const out = await svc.etaReadiness('tok', 'biz-1');

    expect(rpc).toHaveBeenCalledWith('eta_readiness', { p_business_id: 'biz-1' });
    expect(out).toEqual(payload);
  });

  it('returns not-ready when fields are missing', async () => {
    const payload = {
      ready: false,
      missing_fields: [
        { field: 'eta_taxpayer_id', label: 'ETA Taxpayer ID' },
        { field: 'tax_number', label: 'Business Tax Registration Number' },
      ],
      invoice_stats: { total: 3, with_vat: 3, with_buyer_tax: 0, currency_egp: 3 },
    };
    const rpc = jest.fn().mockResolvedValue({ data: payload, error: null });
    const svc = new ReportsService(makeSupabase(rpc));

    const out = await svc.etaReadiness('tok', 'biz-1') as typeof payload;
    expect(out.ready).toBe(false);
    expect(out.missing_fields.length).toBe(2);
  });
});

describe('ReportsService.profitLoss', () => {
  it('never returns profit under the name of cash', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: { operating_profit: 48425, net_cash_flow: 48425 }, error: null });
    const svc = new ReportsService({ forUser: () => ({ rpc }) } as any);
    await expect(svc.profitLoss('jwt', 'b', { from: '2026-12-01', to: '2026-12-24' })).resolves.toEqual({ operating_profit: 48425 });
  });
});
