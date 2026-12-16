import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BillingService } from './billing.service';

/** A tiny stand-in for the PostgREST query builder: every filter returns itself, awaiting gives `result`. */
function db(result: { data: unknown; error: unknown }) {
  const q: any = {};
  for (const m of ['from', 'select', 'eq', 'in', 'order', 'limit']) q[m] = jest.fn(() => q);
  q.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
  return q;
}

function service(result: { data: unknown; error: unknown }) {
  const supabase = { forUser: () => db(result) } as any;
  return new BillingService(supabase, {} as any, {} as any, {} as any);
}

describe('BillingService.checkoutStatus', () => {
  const id = 'raqimo-d13b209c-pro-1765879200000';

  it('refuses anything that is not one of our checkout references', async () => {
    await expect(service({ data: [], error: null }).checkoutStatus('t', 'b', 'raqimo-x-pro-1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service({ data: [], error: null }).checkoutStatus('t', 'b', `${id};drop`)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('is pending until the webhook records the payment, then paid', async () => {
    await expect(service({ data: [{ status: 'pending' }], error: null }).checkoutStatus('t', 'b', id))
      .resolves.toEqual({ merchantOrderId: id, plan: 'pro', amountEgp: 1199, status: 'pending' });
    await expect(service({ data: [{ status: 'pending' }, { status: 'success' }], error: null }).checkoutStatus('t', 'b', id))
      .resolves.toMatchObject({ status: 'paid' });
    await expect(service({ data: [{ status: 'pending' }, { status: 'failed' }], error: null }).checkoutStatus('t', 'b', id))
      .resolves.toMatchObject({ status: 'failed' });
  });

  it('is not found when the checkout belongs to another business (RLS hides it)', async () => {
    await expect(service({ data: [], error: null }).checkoutStatus('t', 'b', id)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('BillingService.plans', () => {
  it('offers Starter, Pro and Business (never the trial)', () => {
    const s = new BillingService({} as any, { enabled: true } as any, {} as any, {} as any);
    expect(s.plans().map((p) => p.id)).toEqual(['starter', 'pro', 'business']);
    expect(s.plans().map((p) => p.priceEgp)).toEqual([799, 1199, 2999]);
  });
});
