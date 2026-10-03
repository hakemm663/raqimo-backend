/**
 * Additional unit tests for PaymentsService: happy-path CRUD and expense methods.
 * Error-code guards (overpayment, void, draft, currency mismatch) live in
 * payments.service.spec.ts. This file covers the remaining service surface.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import type { SupabaseService } from '../../supabase/supabase.service';

function chain(resolver: () => unknown) {
  const proxy: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          const p = Promise.resolve(resolver());
          return p.then.bind(p);
        }
        if (['maybeSingle', 'single'].includes(prop as string)) return () => Promise.resolve(resolver());
        return () => proxy;
      },
    },
  );
  return proxy;
}

const BID = '11111111-1111-1111-1111-111111111111';
const UID = '22222222-2222-2222-2222-222222222222';
const INV_ID = 'iiiiiiii-iiii-4iii-iiii-iiiiiiiiiiii';
const PAY_ID = 'pppppppp-pppp-4ppp-pppp-pppppppppppp';
const EXP_ID = 'eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee';

const SENT_INVOICE = { id: INV_ID, invoice_number: 'INV-001', total: 500, amount_paid: 0, status: 'sent', currency: 'EGP', business_id: BID };
const PAYMENT = { id: PAY_ID, business_id: BID, invoice_id: INV_ID, amount: 200, currency: 'EGP', method: 'cash' };
const EXPENSE = { id: EXP_ID, business_id: BID, amount: 300, category: 'supplies', description: null };

function makeService(tableMap: Record<string, unknown>) {
  const forUser = () => ({
    from: (table: string) =>
      chain(() => tableMap[table] ?? { data: null, error: null }),
    rpc: () => Promise.resolve({ data: null, error: null }),
  });
  const supabase = { forUser } as unknown as SupabaseService;
  const notifications = { notifyPaymentReceived: jest.fn().mockResolvedValue(undefined) } as any;
  const audit = { record: jest.fn() } as any;
  return new PaymentsService(supabase, notifications, audit);
}

// ── listPayments ──────────────────────────────────────────────────────────────

describe('PaymentsService.listPayments', () => {
  it('returns paginated payments', async () => {
    const svc = makeService({ payments: { data: [PAYMENT], error: null, count: 1 } });
    const result = await svc.listPayments('tok', BID, {});
    expect(result.data).toHaveLength(1);
    expect(result.pagination).toMatchObject({ total: 1, limit: 50, offset: 0 });
  });
});

// ── createPayment (standalone — no invoiceId) ─────────────────────────────────

describe('PaymentsService.createPayment — standalone', () => {
  it('inserts a standalone payment (no invoiceId)', async () => {
    const svc = makeService({
      payments: { data: PAYMENT, error: null },
      businesses: { data: { default_currency: 'EGP' }, error: null },
    });
    const result = await svc.createPayment('tok', UID, BID, { amount: 200 });
    expect(result).toMatchObject({ id: PAY_ID });
  });
});

// ── updatePayment ─────────────────────────────────────────────────────────────

describe('PaymentsService.updatePayment', () => {
  it('updates the payment and returns new data', async () => {
    const updated = { ...PAYMENT, amount: 300 };
    const svc = makeService({ payments: { data: updated, error: null } });
    const result = await svc.updatePayment('tok', UID, BID, PAY_ID, { amount: 300 });
    expect(result.amount).toBe(300);
  });

  it('throws BadRequestException when no fields are provided', async () => {
    const svc = makeService({ payments: { data: PAYMENT, error: null } });
    await expect(svc.updatePayment('tok', UID, BID, PAY_ID, {}))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws NotFoundException when payment is not found', async () => {
    const svc = makeService({ payments: { data: null, error: null } });
    await expect(svc.updatePayment('tok', UID, BID, PAY_ID, { amount: 100 }))
      .rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── deletePayment ─────────────────────────────────────────────────────────────

describe('PaymentsService.deletePayment', () => {
  it('deletes and returns { id, deleted: true }', async () => {
    const svc = makeService({ payments: { data: { id: PAY_ID, amount: 200, invoice_id: INV_ID }, error: null } });
    const result = await svc.deletePayment('tok', UID, BID, PAY_ID);
    expect(result).toEqual({ id: PAY_ID, deleted: true });
  });

  it('throws NotFoundException when payment is not found', async () => {
    const svc = makeService({ payments: { data: null, error: null } });
    await expect(svc.deletePayment('tok', UID, BID, PAY_ID))
      .rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── listInstallments ──────────────────────────────────────────────────────────

describe('PaymentsService.listInstallments', () => {
  it('returns installments for a business', async () => {
    const svc = makeService({ invoice_installments: { data: [], error: null } });
    const result = await svc.listInstallments('tok', BID);
    expect(result.data).toEqual([]);
  });
});

// ── listExpenses ──────────────────────────────────────────────────────────────

describe('PaymentsService.listExpenses', () => {
  it('returns paginated expenses', async () => {
    const svc = makeService({ expenses: { data: [EXPENSE], error: null, count: 1 } });
    const result = await svc.listExpenses('tok', BID, {});
    expect(result.data).toHaveLength(1);
    expect(result.pagination.total).toBe(1);
  });

  it('supports page-based offset', async () => {
    const svc = makeService({ expenses: { data: [], error: null, count: 0 } });
    const result = await svc.listExpenses('tok', BID, { page: 3, limit: 10 });
    expect(result.pagination.offset).toBe(20);
  });
});

// ── createExpense ─────────────────────────────────────────────────────────────

describe('PaymentsService.createExpense', () => {
  it('inserts and returns the expense', async () => {
    const svc = makeService({
      expenses: { data: EXPENSE, error: null },
      businesses: { data: { default_currency: 'EGP' }, error: null },
    });
    const result = await svc.createExpense('tok', UID, BID, { amount: 300, category: 'supplies' });
    expect(result).toMatchObject({ id: EXP_ID, amount: 300 });
  });
});

// ── updateExpense ─────────────────────────────────────────────────────────────

describe('PaymentsService.updateExpense', () => {
  it('updates and returns new expense data', async () => {
    const updated = { ...EXPENSE, amount: 400 };
    const svc = makeService({ expenses: { data: updated, error: null } });
    const result = await svc.updateExpense('tok', UID, BID, EXP_ID, { amount: 400 });
    expect((result as any).amount).toBe(400);
  });

  it('throws BadRequestException when no fields are provided', async () => {
    const svc = makeService({ expenses: { data: EXPENSE, error: null } });
    await expect(svc.updateExpense('tok', UID, BID, EXP_ID, {}))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws NotFoundException when expense is not found', async () => {
    const svc = makeService({ expenses: { data: null, error: null } });
    await expect(svc.updateExpense('tok', UID, BID, EXP_ID, { amount: 100 }))
      .rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── deleteExpense ─────────────────────────────────────────────────────────────

describe('PaymentsService.deleteExpense', () => {
  it('deletes and returns { id, deleted: true }', async () => {
    const svc = makeService({ expenses: { data: { id: EXP_ID, amount: 300, category: 'supplies' }, error: null } });
    const result = await svc.deleteExpense('tok', UID, BID, EXP_ID);
    expect(result).toEqual({ id: EXP_ID, deleted: true });
  });

  it('throws NotFoundException when expense is not found', async () => {
    const svc = makeService({ expenses: { data: null, error: null } });
    await expect(svc.deleteExpense('tok', UID, BID, EXP_ID))
      .rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── expenseCategories ─────────────────────────────────────────────────────────

describe('PaymentsService.expenseCategories', () => {
  it('returns categories sorted by usage count', async () => {
    const rows = [
      { category: 'rent' },
      { category: 'supplies' },
      { category: 'rent' },
      { category: 'rent' },
    ];
    const svc = makeService({ expenses: { data: rows, error: null } });
    const result = await svc.expenseCategories('tok', BID);
    expect(result.data[0]).toMatchObject({ category: 'rent', uses: 3 });
  });
});

// ── payInvoice — happy path ───────────────────────────────────────────────────

describe('PaymentsService.payInvoice — happy path', () => {
  it('creates a payment and returns payment + invoice summary', async () => {
    const tableMap: Record<string, unknown> = {
      invoices: { data: { ...SENT_INVOICE, amount_paid: 0 }, error: null },
      payments: { data: PAYMENT, error: null },
      invoice_installments: { data: [], error: null, count: 0 },
    };
    const forUser = () => ({
      from: (table: string) => chain(() => tableMap[table] ?? { data: null, error: null }),
      rpc: () => Promise.resolve({ data: null, error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const notifications = { notifyPaymentReceived: jest.fn().mockResolvedValue(undefined) } as any;
    const audit = { record: jest.fn() } as any;
    const svc = new PaymentsService(supabase, notifications, audit);

    const result = await svc.payInvoice('tok', UID, BID, INV_ID, { amount: 200 });
    expect(result.payment).toMatchObject({ id: PAY_ID, amount: 200 });
  });
});
