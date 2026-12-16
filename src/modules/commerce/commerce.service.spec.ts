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

describe('CommerceService — till shifts and receipt', () => {
  function svc(result: { data: unknown; error: unknown }) {
    const rpc = jest.fn().mockResolvedValue(result);
    const service = new CommerceService({ forUser: jest.fn().mockReturnValue({ rpc }) } as any);
    jest.spyOn(service, 'getOrder').mockResolvedValue({ id: 'o1' } as any);
    return { service, rpc };
  }

  it('opens and closes the caller\'s shift through the database', async () => {
    const { service, rpc } = svc({ data: { id: 's1', expectedCash: 2950 }, error: null });
    await service.openShift('t', 'b', { openingCash: 500 });
    expect(rpc).toHaveBeenLastCalledWith('pos_shift_open', { p_business: 'b', p_opening: 500 });
    await expect(service.closeShift('t', 'b', { countedCash: 2900, notes: '  handed to manager ' })).resolves.toEqual({ id: 's1', expectedCash: 2950 });
    expect(rpc).toHaveBeenLastCalledWith('pos_shift_close', { p_business: 'b', p_counted: 2900, p_notes: 'handed to manager' });
  });

  it('returns null when no shift is open, and the receipt for an order of this business', async () => {
    const { service, rpc } = svc({ data: null, error: null });
    await expect(service.currentShift('t', 'b')).resolves.toBeNull();
    await service.receipt('t', 'b', 'o1');
    expect(service.getOrder).toHaveBeenCalledWith('t', 'b', 'o1');
    expect(rpc).toHaveBeenLastCalledWith('pos_receipt', { p_order_id: 'o1' });
  });

  it('surfaces database refusals as API errors', async () => {
    const { service } = svc({ data: null, error: { code: 'P0001', message: 'Your shift is already open.', hint: 'shift_already_open' } });
    await expect(service.openShift('t', 'b', { openingCash: 0 })).rejects.toBeDefined();
  });
});
