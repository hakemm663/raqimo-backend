import { BadRequestException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import type { SupabaseService } from '../../supabase/supabase.service';

/**
 * Unit tests for PaymentsService edge-case guards.
 * The DB trigger is the backstop; these tests prove the TS layer surfaces
 * clear, typed errors BEFORE the DB call so the client gets a useful message.
 */

/** Chainable proxy builder — every builder method returns itself; awaiting or
 *  calling terminal methods resolves to the `resolver()` result. */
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

function makeService(invoiceRow: unknown) {
  const forUser = () => ({
    from: (table: string) =>
      chain(() => {
        if (table === 'invoices') return { data: invoiceRow, error: null };
        if (table === 'payments') return { data: { id: 'pay-1', amount: 100 }, error: null };
        if (table === 'businesses') return { data: { default_currency: 'EGP' }, error: null };
        return { data: null, error: null };
      }),
  });
  const supabase = { forUser } as unknown as SupabaseService;
  const notifications = { notifyPaymentReceived: jest.fn() } as any;
  const audit = { record: jest.fn() } as any;
  return new PaymentsService(supabase, notifications, audit);
}

const BID = '11111111-1111-1111-1111-111111111111';
const UID = '22222222-2222-2222-2222-222222222222';
const INV_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('PaymentsService.payInvoice — guards', () => {
  it('rejects a payment on a void invoice with code payment_on_void_invoice', async () => {
    const svc = makeService({ id: INV_ID, invoice_number: 'INV-001', total: 500, amount_paid: 0, status: 'void', currency: 'EGP', business_id: BID });
    await expect(svc.payInvoice('tok', UID, BID, INV_ID, { amount: 100 }))
      .rejects.toMatchObject({ response: { error: 'payment_on_void_invoice' } });
  });

  it('rejects a payment on a draft invoice with code payment_on_draft_invoice', async () => {
    const svc = makeService({ id: INV_ID, invoice_number: 'INV-002', total: 500, amount_paid: 0, status: 'draft', currency: 'EGP', business_id: BID });
    await expect(svc.payInvoice('tok', UID, BID, INV_ID, { amount: 100 }))
      .rejects.toMatchObject({ response: { error: 'payment_on_draft_invoice' } });
  });

  it('rejects an overpayment with code overpayment', async () => {
    // Invoice total=500, already paid 200, so outstanding=300. Trying to pay 400 → overpayment.
    const svc = makeService({ id: INV_ID, invoice_number: 'INV-003', total: 500, amount_paid: 200, status: 'partial', currency: 'EGP', business_id: BID });
    await expect(svc.payInvoice('tok', UID, BID, INV_ID, { amount: 400 }))
      .rejects.toMatchObject({ response: { error: 'overpayment' } });
  });

  it('accepts exact-outstanding payment without throwing', async () => {
    const svc = makeService({ id: INV_ID, invoice_number: 'INV-004', total: 500, amount_paid: 200, status: 'partial', currency: 'EGP', business_id: BID });
    // Should not throw (outstanding = 300, paying exactly 300).
    await expect(svc.payInvoice('tok', UID, BID, INV_ID, { amount: 300 })).resolves.toBeDefined();
  });

  it('rejects a payment in a different currency with code payment_currency_mismatch', async () => {
    const svc = makeService({ id: INV_ID, invoice_number: 'INV-005', total: 500, amount_paid: 0, status: 'sent', currency: 'USD', business_id: BID });
    await expect(svc.payInvoice('tok', UID, BID, INV_ID, { amount: 100, currency: 'EGP' as any }))
      .rejects.toMatchObject({ response: { error: 'payment_currency_mismatch' } });
  });
});
