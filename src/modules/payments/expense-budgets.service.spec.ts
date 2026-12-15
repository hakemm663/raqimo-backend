import { ExpenseBudgetsService } from './expense-budgets.service';

describe('ExpenseBudgetsService', () => {
  it('reads the month status from Postgres', async () => {
    const rpc = jest.fn(async () => ({ data: { budgets: [] }, error: null }));
    await new ExpenseBudgetsService({ forUser: () => ({ rpc }) } as any).status('t', 'b', '2026-12-10');
    expect(rpc).toHaveBeenCalledWith('expense_budget_status', { p_business_id: 'b', p_month: '2026-12-10' });
  });
  it('stores snake_case columns and maps a duplicate category to 409', async () => {
    const calls: any[] = [];
    const q: any = new Proxy({}, { get(_t, p: string) {
      if (p === 'single') return async () => ({ data: null, error: { code: '23505', message: 'raw' } });
      return (...a: any[]) => { calls.push([p, a]); return q; };
    } });
    const svc = new ExpenseBudgetsService({ forUser: () => ({ from: () => q }) } as any);
    await expect(svc.create('t', 'b', { category: ' Fuel ', amount: 1000, alertPct: 90 })).rejects.toMatchObject({ status: 409 });
    expect(calls.find(([p]) => p === 'insert')[1][0]).toEqual({ category: 'Fuel', amount: 1000, alert_pct: 90, business_id: 'b' });
  });
});
