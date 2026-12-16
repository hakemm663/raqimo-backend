import { CommerceService } from './commerce.service';

function setup(order: { channel: string; status: string }) {
  const rpc = jest.fn().mockResolvedValue({ data: 'inv-1', error: null });
  const supabase = { forUser: jest.fn().mockReturnValue({ rpc }) } as any;
  const service = new CommerceService(supabase);
  const update = jest.fn().mockResolvedValue({});
  (service as any).orders = jest.fn().mockReturnValue({ update });
  jest.spyOn(service, 'getOrder').mockResolvedValue({ id: 'o1', order_number: 'ORD-1', total: 900, currency_code: 'EGP', ...order } as any);
  return { service, rpc, update };
}

describe('CommerceService — checkout', () => {
  it('closes a paid counter sale so it is not waiting to be prepared', async () => {
    const { service, rpc, update } = setup({ channel: 'pos', status: 'confirmed' });
    const r = await service.invoiceOrder('t', 'b', 'o1', { mode: 'paid_now', paymentMethod: 'cash' } as any);
    expect(rpc).toHaveBeenCalledWith('order_checkout', expect.objectContaining({ p_order_id: 'o1', p_mode: 'paid_now' }));
    expect(update).toHaveBeenCalledWith('o1', { status: 'delivered' }, 'id');
    expect(r.receipt).toEqual(expect.objectContaining({ invoiceId: 'inv-1', paid: true, method: 'cash', total: 900 }));
  });

  it('leaves pay-later and non-counter orders in the preparation flow', async () => {
    for (const [order, mode] of [
      [{ channel: 'pos', status: 'confirmed' }, 'sent'],
      [{ channel: 'whatsapp', status: 'confirmed' }, 'paid_now'],
      [{ channel: 'pos', status: 'dispatched' }, 'paid_now'],
    ] as const) {
      const { service, update } = setup(order);
      await service.invoiceOrder('t', 'b', 'o1', { mode } as any);
      expect(update).not.toHaveBeenCalled();
    }
  });
});
