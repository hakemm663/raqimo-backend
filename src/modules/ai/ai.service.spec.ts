import { AiService } from './ai.service';
import type { SupabaseService } from '../../supabase/supabase.service';
import type { ReportsService } from '../reports/reports.service';
import type { InsightsService } from './insights/insights.service';

/**
 * The executive audit is the first "Raqimo Intelligence" surface a user sees.
 * It must behave for EVERY user state:
 *   - a brand-new business with no data → a warm welcome, never "you kept EGP 0"
 *   - an existing business → the real, grounded audit (unchanged)
 * GROQ_API_KEY is unset under test, so the service is `enabled === false` and the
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
  return new AiService(supabase, reports, insights);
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
