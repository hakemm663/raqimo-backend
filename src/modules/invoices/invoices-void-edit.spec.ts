import { BadRequestException } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import type { SupabaseService } from '../../supabase/supabase.service';

/**
 * Unit tests for InvoicesService void / edit guards (Task 3 edge cases).
 * Proves that editing a void invoice surfaces a clear 400 with error code
 * 'invoice_void', not a silent DB rejection.
 */
function chain(resolver: () => unknown) {
  const proxy: any = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') {
        const p = Promise.resolve(resolver());
        return p.then.bind(p);
      }
      if (['maybeSingle', 'single'].includes(prop as string)) return () => Promise.resolve(resolver());
      return () => proxy;
    },
  });
  return proxy;
}

/** Make a minimal InvoicesService with a single known invoice row. */
function makeService(invoiceRow: Record<string, unknown>) {
  const forUser = () => ({
    from: () =>
      chain(() => ({ data: invoiceRow, error: null })),
    rpc: () => Promise.resolve({ data: null, error: null }),
  });
  const supabase = { forUser } as unknown as SupabaseService;
  const notifications = { sendToUser: jest.fn() } as any;
  const audit = { record: jest.fn() } as any;
  return new InvoicesService(supabase, notifications, audit);
}

const BID  = '11111111-1111-1111-1111-111111111111';
const UID  = '22222222-2222-2222-2222-222222222222';
const INV  = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const voidInvoice: Record<string, unknown> = {
  id: INV, invoice_number: 'INV-099', status: 'void',
  total: 1000, amount_paid: 0, currency: 'EGP',
  due_date: null, notes: null, discount_amount: 0,
  subtotal: 1000, discount_amount_col: 0, vat_rate: 14, vat_amount: 0,
  issue_date: '2026-09-01', public_share_token: 'tok',
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  customer: null, items: [],
};

describe('InvoicesService.update — void / paid guards', () => {
  it('rejects editing a void invoice with error code invoice_void', async () => {
    const svc = makeService(voidInvoice);
    await expect(svc.update('tok', UID, BID, INV, { notes: 'new note' }))
      .rejects.toMatchObject({ response: { error: 'invoice_void' } });
  });

  it('rejects editing a void invoice even when other fields are provided', async () => {
    const svc = makeService(voidInvoice);
    await expect(svc.update('tok', UID, BID, INV, { dueDate: '2026-12-31', notes: 'test' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows the idempotent void transition on an already-void invoice (no error)', async () => {
    const svc = makeService(voidInvoice);
    // Passing { status: 'void' } on a void invoice is idempotent — it should NOT throw.
    const res = await svc.update('tok', UID, BID, INV, { status: 'void' });
    expect((res as any).status).toBe('void');
  });
});
