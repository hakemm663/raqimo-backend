import { AiService } from './ai.service';
import type { SupabaseService } from '../../supabase/supabase.service';
import type { ReportsService } from '../reports/reports.service';
import type { InsightsService } from './insights/insights.service';

/**
 * The executive audit is the first "Raqimo Intelligence" surface a user sees.
 * It must behave for EVERY user state:
 *   - a brand-new business with no data → a warm welcome, never "you kept EGP 0"
 *   - an existing business → the real, grounded audit (unchanged)
 * The agent service is not connected under test, so the service is `enabled === false` and the
 * grounded path is deterministic (no network) — exactly what we assert here.
 */
function makeService(homeValue: unknown, insightsValue: unknown[] = []): AiService {
  const supabase = {} as unknown as SupabaseService;
  const reports = {
    home: jest.fn().mockResolvedValue(homeValue),
  } as unknown as ReportsService;
  const insights = {
    insights: jest.fn().mockResolvedValue({ insights: insightsValue }),
  } as unknown as InsightsService;
  return new AiService(supabase, reports, insights, {} as any, {} as any, { record: jest.fn() } as any, {} as any, { ready: () => false } as any, {} as any);
}

describe('AiService.executiveAudit — every user state', () => {
  it('greets a brand-new business (all zeros) with a bilingual welcome, no "EGP 0"', async () => {
    const svc = makeService({
      currency_code: 'EGP',
      revenue: 0, collected: 0, expenses: 0, net_profit: 0,
      outstanding: 0, outstanding_invoice_count: 0, collection_rate: 0,
    });

    const res = (await svc.executiveAudit('token', 'biz-1')) as any;

    expect(res.source).toBe('welcome');
    expect(res.headline.en).toContain('Welcome');
    expect(res.headline.ar.length).toBeGreaterThan(0);
    expect(res.summary.en.length).toBeGreaterThan(0);
    expect(res.summary.ar.length).toBeGreaterThan(0);
    expect(res.actions.length).toBeGreaterThan(0);
    expect(res.actions.every((a: any) => a.en && a.ar)).toBe(true);
    // Never show a bogus zero figure to a new user.
    expect(JSON.stringify(res)).not.toContain('EGP 0');
  });

  it('shows the welcome (never crashes) when the home payload is unavailable', async () => {
    const svc = makeService(null);
    const res = (await svc.executiveAudit('token', 'biz-1')) as any;
    expect(res.source).toBe('welcome');
  });

  it('gives an existing business the grounded deterministic audit (unchanged)', async () => {
    const svc = makeService({
      currency_code: 'EGP',
      revenue: 70338, collected: 61218, expenses: 22600, net_profit: 38618,
      outstanding: 9120, outstanding_invoice_count: 1, collection_rate: 87,
    });

    const res = (await svc.executiveAudit('token', 'biz-1')) as any;

    expect(res.source).toBe('fallback'); // model disabled under test → deterministic path
    expect(res.headline.en).toContain('38,618');
    expect(res.summary.en).toContain('87%');
    expect(res.summary.en).toContain('9,120');
  });
});

/** Reports double exposing every method screenAnalysis reaches, all overridable. */
function makeAnalyzeService(reportsImpl: Record<string, jest.Mock> = {}): AiService {
  const supabase = {} as unknown as SupabaseService;
  const reports = {
    home: jest.fn().mockResolvedValue(null),
    topCustomers: jest.fn().mockResolvedValue([]),
    topDebtors: jest.fn().mockResolvedValue([]),
    expensesByCategory: jest.fn().mockResolvedValue([]),
    burnRate: jest.fn().mockResolvedValue(null),
    cashFlowForecast: jest.fn().mockResolvedValue(null),
    receivablesAging: jest.fn().mockResolvedValue([]),
    ...reportsImpl,
  } as unknown as ReportsService;
  const insights = { insights: jest.fn().mockResolvedValue({ insights: [] }) } as unknown as InsightsService;
  return new AiService(supabase, reports, insights, {} as any, {} as any, { record: jest.fn() } as any, {} as any, { ready: () => false } as any, {} as any);
}

describe('AiService.screenAnalysis — intelligence on every screen', () => {
  it('welcomes an empty customers screen instead of erroring', async () => {
    const res = (await makeAnalyzeService().screenAnalysis('t', 'b', 'customers')) as any;
    expect(res.scope).toBe('customers');
    expect(res.source).toBe('welcome');
    expect(res.actions.every((a: any) => a.en && a.ar)).toBe(true);
  });

  it('names the top debtor and best customer for a populated customers screen', async () => {
    const svc = makeAnalyzeService({
      topCustomers: jest.fn().mockResolvedValue([{ customer_id: 'c1', name: 'John Appleseed', invoiced: 36366, outstanding: 0, oldest_overdue_days: 0 }]),
      topDebtors: jest.fn().mockResolvedValue([{ customer_id: 'c3', name: 'Fatma Amer', outstanding: 7120, oldest_overdue_days: 5, overdue_count: 1 }]),
    });
    const res = (await svc.screenAnalysis('t', 'b', 'customers')) as any;
    expect(res.source).toBe('fallback'); // model off under test
    expect(res.headline.en).toContain('Fatma Amer');
    expect(res.headline.en).toContain('7,120');
    expect(res.summary.en).toContain('John Appleseed');
    expect(res.actions[0].ar).toBeTruthy();
  });

  it('breaks down expenses by top category', async () => {
    const svc = makeAnalyzeService({
      expensesByCategory: jest.fn().mockResolvedValue([
        { category: 'marketing', amount: 9000, share: 0.6 },
        { category: 'rent', amount: 6000, share: 0.4 },
      ]),
    });
    const res = (await svc.screenAnalysis('t', 'b', 'expenses')) as any;
    expect(res.source).toBe('fallback');
    expect(res.headline.en).toContain('15,000');
    expect(res.summary.en).toContain('marketing');
  });

  it('routes overview to the executive audit and keeps the scope label', async () => {
    const res = (await makeAnalyzeService({ home: jest.fn().mockResolvedValue(null) }).screenAnalysis('t', 'b', 'overview')) as any;
    expect(res.scope).toBe('overview');
    expect(res.source).toBe('welcome'); // null home → empty → welcome
  });

  it('defaults an unknown scope to overview', async () => {
    const res = (await makeAnalyzeService().screenAnalysis('t', 'b', 'bogus')) as any;
    expect(res.scope).toBe('overview');
  });
});

describe('AiService.listHistory', () => {
  function makeHistoryService(rows: unknown[], count = rows.length) {
    const chain = {
      eq: jest.fn().mockReturnThis(),
      order: jest.fn().mockReturnThis(),
      range: jest.fn().mockResolvedValue({ data: rows, error: null, count }),
    };
    const from = jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue(chain) });
    const supabase = { forUser: jest.fn().mockReturnValue({ from }) } as any;
    return new AiService(supabase, {} as any, {} as any, {} as any, {} as any, { record: jest.fn() } as any, {} as any, { ready: () => false } as any, {} as any);
  }

  it('returns paginated items in the expected shape', async () => {
    const row = { id: 'abc', tool_name: 'create_invoice', status: 'executed', arguments: { amount: 100 }, created_at: '2026-12-01T10:00:00Z', executed_at: '2026-12-01T10:01:00Z', expires_at: '2026-12-01T10:15:00Z' };
    const svc = makeHistoryService([row], 1);
    const res = await svc.listHistory('tok', 'biz', {});
    expect(res.total).toBe(1);
    expect(res.page).toBe(1);
    expect(res.limit).toBe(20);
    expect(res.items[0].tool).toBe('create_invoice');
    expect(res.items[0].arguments).toEqual({ amount: 100 });
  });

  it('applies page and limit to the range', async () => {
    const svc = makeHistoryService([], 0);
    await svc.listHistory('tok', 'biz', { page: 3, limit: 10 });
    const chain = (svc as any).supabase.forUser().from().select();
    expect(chain.range).toHaveBeenCalledWith(20, 29);
  });

  it('caps limit at 100', async () => {
    const svc = makeHistoryService([], 0);
    await svc.listHistory('tok', 'biz', { page: 1, limit: 999 });
    const chain = (svc as any).supabase.forUser().from().select();
    expect(chain.range).toHaveBeenCalledWith(0, 99);
  });
});
