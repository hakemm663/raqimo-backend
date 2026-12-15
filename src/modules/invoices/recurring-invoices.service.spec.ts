import { RecurringInvoicesService } from './recurring-invoices.service';

const B = '02bd3679-918a-4bc4-9508-856f4738a51c';
const C = 'e1000000-0000-0000-0000-000000000001';

function db(results: any[]) {
  const calls: [string, any[]][] = [];
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(results.shift() ?? { data: null, error: null }).then(res, rej);
      if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(results.shift() ?? { data: null, error: null });
      return (...a: any[]) => { calls.push([prop, a]); return q; };
    },
  });
  return { client: { from: (t: string) => { calls.push(['from', [t]]); return q; } }, calls };
}

describe('RecurringInvoicesService', () => {
  it('stores trimmed invoice lines and snake_case schedule fields', async () => {
    const { client, calls } = db([{ data: { id: 'r1' }, error: null }]);
    const svc = new RecurringInvoicesService({ forUser: () => client } as any);
    await svc.create('t', B, { customerId: C, name: ' Retainer ', frequency: 'monthly', startDate: '2099-01-31', issueAs: 'draft',
      items: [{ description: ' SEO ', quantity: 1, unitPrice: 1500 } as any] });
    const row = calls.find(([p]) => p === 'insert')![1][0];
    expect(row).toMatchObject({ business_id: B, customer_id: C, name: 'Retainer', frequency: 'monthly', start_date: '2099-01-31', issue_as: 'draft',
      items: [{ product_id: null, description: 'SEO', description_ar: null, quantity: 1, unit_price: 1500, cost_price: null }] });
    expect(row).not.toHaveProperty('next_run_date');
  });

  it('pausing sends only the status', async () => {
    const { client, calls } = db([{ data: { id: 'r1', status: 'paused' }, error: null }]);
    await new RecurringInvoicesService({ forUser: () => client } as any).update('t', B, 'r1', { status: 'paused' });
    expect(calls.find(([p]) => p === 'update')![1][0]).toEqual({ status: 'paused' });
  });

  it('returns a schedule with the invoices it issued', async () => {
    const { client } = db([{ data: { id: 'r1', name: 'Retainer' }, error: null }, { data: [{ id: 'i1', recurring_period: '2027-01-01' }], error: null }]);
    const r = await new RecurringInvoicesService({ forUser: () => client } as any).get('t', B, 'r1');
    expect(r).toEqual({ id: 'r1', name: 'Retainer', invoices: [{ id: 'i1', recurring_period: '2027-01-01' }] });
  });
});
