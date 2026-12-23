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

  it('passes a sale discount to the database only when there is one', async () => {
    const { service, rpc } = setup({ channel: 'pos', status: 'confirmed' });
    await service.invoiceOrder('t', 'b', 'o1', { mode: 'paid_now', discount: 90 } as any);
    expect(rpc).toHaveBeenLastCalledWith('order_checkout', expect.objectContaining({ p_discount: 90 }));
    await service.invoiceOrder('t', 'b', 'o1', { mode: 'paid_now' } as any);
    expect(rpc.mock.calls[1][1]).not.toHaveProperty('p_discount');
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

describe('CommerceService — returns and exchanges', () => {
  function svc(result: { data: unknown; error: unknown }) {
    const rpc = jest.fn().mockResolvedValue(result);
    const service = new CommerceService({ forUser: jest.fn().mockReturnValue({ rpc }) } as any);
    jest.spyOn(service, 'getOrder').mockResolvedValue({ id: 'o1' } as any);
    return { service, rpc };
  }
  const lines = [{ orderItemId: 'i1', quantity: 1 }];

  it('looks a sale up by the code on the receipt', async () => {
    const { service, rpc } = svc({ data: null, error: null });
    await expect(service.returnLookup('t', 'b', { code: ' inv-2026-0008 ' })).resolves.toBeNull();
    expect(rpc).toHaveBeenCalledWith('pos_return_lookup', { p_business: 'b', p_code: 'inv-2026-0008' });
  });

  it('refunds only a sale of this business, through the database', async () => {
    const { service, rpc } = svc({ data: { returnNumber: 'RET-2026-0001', refunded: 513 }, error: null });
    await service.refund('t', 'b', { orderId: 'o1', lines, method: 'cash', reason: '  wrong size ' });
    expect(service.getOrder).toHaveBeenCalledWith('t', 'b', 'o1');
    expect(rpc).toHaveBeenCalledWith('pos_return', { p_order_id: 'o1', p_lines: lines, p_method: 'cash', p_reason: 'wrong size' });
  });

  it('checks both sales belong to the business before an exchange', async () => {
    const { service, rpc } = svc({ data: { due: 87 }, error: null });
    await service.exchange('t', 'b', { returnOrderId: 'o1', newOrderId: 'o2', lines, method: 'card' });
    expect(service.getOrder).toHaveBeenCalledWith('t', 'b', 'o1');
    expect(service.getOrder).toHaveBeenCalledWith('t', 'b', 'o2');
    expect(rpc).toHaveBeenCalledWith('pos_exchange', {
      p_return_order: 'o1', p_lines: lines, p_reason: null, p_new_order: 'o2', p_method: 'card',
    });
  });

  it('turns an over-return into a 400 and an unpaid sale into a 409', async () => {
    const over = svc({ data: null, error: { code: 'P0001', message: 'x', hint: 'return_qty_invalid' } });
    await expect(over.service.refund('t', 'b', { orderId: 'o1', lines, method: 'cash' })).rejects.toMatchObject({ status: 400 });
    const unpaid = svc({ data: null, error: { code: 'P0001', message: 'x', hint: 'return_not_paid' } });
    await expect(unpaid.service.refund('t', 'b', { orderId: 'o1', lines, method: 'cash' })).rejects.toMatchObject({ status: 409 });
  });
});

describe('CommerceService — a refused order', () => {
  it('leaves nothing behind when there is not enough stock', async () => {
    const deleted: string[] = [];
    const q = (table: string): any => { const c: any = { insert: async () => ({ error: null }), delete: () => { deleted.push(table); return c; }, eq: () => c, then: (ok: any) => Promise.resolve({ error: null }).then(ok) }; return c; };
    const service = new CommerceService({ forUser: () => ({ from: q }) } as any);
    (service as any).orders = () => ({ insert: async () => ({ id: 'o9' }), update: async () => { throw new Error('Not enough stock (0 available, 50 requested).'); } });
    await expect(service.createOrder('t', 'b', { items: [{ description: 'Grapes', quantity: 50, unitPrice: 350 }] } as any)).rejects.toThrow('Not enough stock');
    expect(deleted).toEqual(['order_items', 'orders']);
  });
});
