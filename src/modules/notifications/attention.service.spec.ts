import { AttentionService } from './attention.service';
import { fakeDb, eqOf, Op } from '../lifecycle/testing/fake-db';

const B = '0b000000-0000-0000-0000-00000000000b';

function svcWith(handler: (op: Op) => any) {
  const { client, log } = fakeDb(handler);
  return { svc: new AttentionService({ forUser: () => client } as any), log };
}

describe('AttentionService.list', () => {
  it('returns nothing when the business is on top of everything', async () => {
    const { svc } = svcWith(() => ({ data: [], count: 0 }));
    await expect(svc.list('jwt', B)).resolves.toEqual([]);
  });

  it('builds cards per problem, urgent first, every query scoped to the business', async () => {
    const { svc, log } = svcWith((op) => {
      if (op.table === 'tasks' && eqOf(op, 'status') === 'blocked') return { data: [{ title: 'Logo', updated_at: '2026-12-01T00:00:00Z' }], count: 1 };
      if (op.table === 'tasks' && op.filters.some(([f, a]) => f === 'lt' && a[0] === 'due_date')) return { data: [{ title: 'Kick-off', due_date: '2026-01-01' }], count: 4 };
      if (op.table === 'invoices') return { data: [{ invoice_number: 'INV-1', total: 1199, amount_paid: 199, currency: 'EGP', due_date: '2026-12-01' }], count: 1 };
      if (op.table === 'deals' && op.filters.some(([f]) => f === 'is')) return { data: [{ title: 'Hana — Pro', stage: 'won', value: 1199, currency_code: 'EGP' }], count: 1 };
      if (op.table === 'business_events') return { data: [{ entity_id: 'd1', data: { fallbacks: 2, projectId: 'p1' }, created_at: '2026-12-20T00:00:00Z' }] };
      return { data: [], count: 0 };
    });
    const items = await svc.list('jwt', B);
    expect(items.map((i) => [i.kind, i.severity, i.count])).toEqual([
      ['tasks_overdue', 'urgent', 4],
      ['invoices_overdue', 'urgent', 1],
      ['deals_to_bill', 'urgent', 1],
      ['onboarding_unassigned', 'warn', 2],
      ['tasks_blocked', 'warn', 1],
    ]);
    const inv = items.find((i) => i.kind === 'invoices_overdue')!;
    expect(inv.body).toContain('1000.00 EGP');
    expect(inv.titleAr).toBeTruthy();
    expect(items.find((i) => i.kind === 'onboarding_unassigned')!.params).toEqual({ projectId: 'p1' });
    for (const op of log) expect(eqOf(op, 'business_id')).toBe(B);
    // Both per-trigger markers (automation.onboarding:deal_won / :invoice_paid) and the legacy one count.
    expect(log.find((o) => o.table === 'business_events')!.filters).toContainEqual(['like', ['kind', 'automation.onboarding%']]);
  });

  it('one failing check (e.g. a table the role cannot read) drops only that card', async () => {
    const { svc } = svcWith((op) => {
      if (op.table === 'leave_requests') return { error: { code: '42501', message: 'permission denied' } };
      if (op.table === 'activities') return { data: [{ title: 'Call Hana', due_at: '2026-12-01T10:00:00Z' }], count: 1 };
      return { data: [], count: 0 };
    });
    const items = await svc.list('jwt', B);
    expect(items.map((i) => i.kind)).toEqual(['followups_overdue']);
  });

  it('shows shop-floor work: orders to prepare, empty shelves and leads nobody called', async () => {
    const { svc } = svcWith((op) => {
      if (op.table === 'orders') return { data: [{ order_number: 'SO-1', created_at: new Date(Date.now() - 3 * 864e5).toISOString() }], count: 2 };
      if (op.table === 'products') return { data: [{ name: 'Orange', stock_qty: 0, low_stock_threshold: 10 }, { name: 'Onion', stock_qty: 4, low_stock_threshold: null }, { name: 'Onion', stock_qty: 5, low_stock_threshold: null }, { name: 'Potato', stock_qty: 90, low_stock_threshold: 10 }] };
      if (op.table === 'customers') return { data: [{ name: 'Gulf Fresh', created_at: '2026-12-01T00:00:00Z' }], count: 1 };
      return { data: [], count: 0 };
    });
    const items = await svc.list('jwt', B);
    expect(items.map((i) => [i.kind, i.severity, i.count])).toEqual([['orders_to_prepare', 'urgent', 2], ['stock_low', 'warn', 3], ['leads_waiting', 'warn', 1]]);
    expect(items[1].title).toBe('1 product out of stock');
    expect(items[1].body).toBe('Restock: Orange, Onion.'); // two sizes of one product are named once
  });

  it('never adds two currencies together', async () => {
    const inv = (total: number, currency: string) => ({ invoice_number: 'INV', total, amount_paid: 0, currency, due_date: '2026-12-01' });
    const { svc } = svcWith((op) => (op.table === 'invoices' ? { data: [inv(1000, 'EGP'), inv(500, 'USD'), inv(250, 'EGP')], count: 3 } : { data: [], count: 0 }));
    expect((await svc.list('jwt', B))[0]).toMatchObject({ amount: 1250, currency: 'EGP', count: 3 });
  });
});
