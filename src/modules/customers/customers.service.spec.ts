import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CustomersService } from './customers.service';
import type { SupabaseService } from '../../supabase/supabase.service';

/**
 * Chainable/awaitable Supabase query mock. Every builder method returns the
 * same proxy; awaiting it (or calling maybeSingle/single) resolves to what
 * `resolver` returns for that table.
 */
function chain(resolver: () => unknown) {
  const proxy: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          const p = Promise.resolve(resolver());
          return p.then.bind(p);
        }
        if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(resolver());
        return () => proxy;
      },
    },
  );
  return proxy;
}

const BID = '11111111-1111-1111-1111-111111111111';
const UID = '22222222-2222-2222-2222-222222222222';
const CID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

const CUSTOMER = { id: CID, name: 'Acme Corp', business_id: BID, code: 'C-AABBCC' };

function makeService(opts: {
  customerRow?: unknown;
  insertResult?: { data: unknown; error: null | { code: string; message: string } };
  updateResult?: unknown;
  invoiceCount?: number;
  balancesResult?: unknown[];
  listCount?: number;
}) {
  const forUser = () => ({
    from: (table: string) =>
      chain(() => {
        if (table === 'customers') {
          return opts.customerRow === undefined
            ? { data: CUSTOMER, error: null }
            : { data: opts.customerRow, error: null, count: opts.listCount ?? 1 };
        }
        if (table === 'invoices') return { data: [], error: null, count: opts.invoiceCount ?? 0 };
        return { data: null, error: null };
      }),
    rpc: () => Promise.resolve({ data: opts.balancesResult ?? [], error: null }),
  });
  const supabase = { forUser } as unknown as SupabaseService;
  return new CustomersService(supabase);
}

// ── findOne ─────────────────────────────────────────────────────────────────

describe('CustomersService.findOne', () => {
  it('returns the customer row when found', async () => {
    const svc = makeService({});
    const result = await svc.findOne('tok', BID, CID);
    expect(result).toMatchObject({ id: CID, name: 'Acme Corp' });
  });

  it('throws NotFoundException when customer is not found (null row)', async () => {
    const svc = makeService({ customerRow: null });
    await expect(svc.findOne('tok', BID, CID)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── list ─────────────────────────────────────────────────────────────────────

describe('CustomersService.list', () => {
  it('returns paginated customers with balances merged', async () => {
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'customers') return { data: [CUSTOMER], error: null, count: 1 };
          return { data: null, error: null };
        }),
      rpc: () =>
        Promise.resolve({
          data: [{ customer_id: CID, invoiced: '500', paid: '200', outstanding: '300', open_invoices: '2', overdue_invoices: '1', last_invoice_date: '2026-01-01' }],
          error: null,
        }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);

    const result = await svc.list('tok', BID, {});
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({
      total_invoiced: 500,
      total_paid: 200,
      outstanding_balance: 300,
      open_invoices: 2,
      overdue_invoices: 1,
    });
    expect(result.pagination).toMatchObject({ limit: 50, offset: 0 });
  });

  it('sorts leads by score and filters by band', async () => {
    const calls: [string, any[]][] = [];
    const rec: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') { const p = Promise.resolve({ data: [], error: null, count: 0 }); return p.then.bind(p); }
        return (...a: any[]) => { calls.push([prop, a]); return rec; };
      },
    });
    const supabase = { forUser: () => ({ from: () => rec, rpc: () => Promise.resolve({ data: [], error: null }) }) } as unknown as SupabaseService;
    await new CustomersService(supabase).list('tok', BID, { sort: 'score', band: 'hot' } as any);
    expect(calls).toContainEqual(['order', ['lead_score', { ascending: false, nullsFirst: false }]]);
    expect(calls).toContainEqual(['eq', ['lead_score_band', 'hot']]);
  });

  it('supports page-based offset', async () => {
    const calls: string[][] = [];
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          calls.push([table]);
          if (table === 'customers') return { data: [], error: null, count: 0 };
          return { data: null, error: null };
        }),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    const result = await svc.list('tok', BID, { page: 2, limit: 10 });
    expect(result.pagination.offset).toBe(10);
  });
});

// ── statement ────────────────────────────────────────────────────────────────

describe('CustomersService.statement', () => {
  it('computes totals excluding draft and void invoices from the running totals', async () => {
    const invoices = [
      { id: 'i1', invoice_number: 'INV-001', issue_date: '2026-01-01', due_date: null, status: 'sent', total: '1000', amount_paid: '0', currency: 'EGP' },
      { id: 'i2', invoice_number: 'INV-002', issue_date: '2026-01-15', due_date: null, status: 'draft', total: '200', amount_paid: '0', currency: 'EGP' },
      { id: 'i3', invoice_number: 'INV-003', issue_date: '2026-01-20', due_date: null, status: 'paid', total: '500', amount_paid: '500', currency: 'EGP' },
    ];
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'customers') return { data: CUSTOMER, error: null };
          if (table === 'invoices') return { data: invoices, error: null };
          return { data: null, error: null };
        }),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);

    const result = await svc.statement('tok', BID, CID);
    // Drafts excluded from totals; non-drafts = INV-001 (1000) + INV-003 (500)
    expect(result.totals.invoiced).toBe(1500);
    expect(result.totals.collected).toBe(500);
    expect(result.totals.outstanding).toBe(1000);
    expect(result.totals.invoice_count).toBe(2);
    // All 3 invoices appear in the list (void excluded at query level, draft included)
    expect(result.invoices).toHaveLength(3);
    // balance_due per invoice
    const inv1 = result.invoices.find((i: any) => i.id === 'i1') as any;
    expect(inv1?.balance_due).toBe(1000);
  });

  it('reports overdue_count correctly', async () => {
    const invoices = [
      { id: 'i1', status: 'overdue', total: '800', amount_paid: '0', currency: 'EGP' },
      { id: 'i2', status: 'overdue', total: '200', amount_paid: '0', currency: 'EGP' },
    ];
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'customers') return { data: CUSTOMER, error: null };
          if (table === 'invoices') return { data: invoices, error: null };
          return { data: null, error: null };
        }),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    const result = await svc.statement('tok', BID, CID);
    expect(result.totals.overdue_count).toBe(2);
  });
});

// ── create ───────────────────────────────────────────────────────────────────

describe('CustomersService.create', () => {
  it('inserts and returns the new customer', async () => {
    const forUser = () => ({
      from: () =>
        chain(() => ({ data: { ...CUSTOMER, code: 'C-123456' }, error: null })),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    const result = await svc.create('tok', BID, { name: 'Acme Corp' });
    expect(result).toMatchObject({ name: 'Acme Corp' });
  });

  it('throws BadRequestException when a provided code is already in use', async () => {
    const forUser = () => ({
      from: () =>
        chain(() => ({ data: null, error: { code: '23505', message: 'duplicate' } })),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    await expect(svc.create('tok', BID, { name: 'X', code: 'C-DUP' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('retries up to 3 times on code collision when code is auto-generated', async () => {
    let attempt = 0;
    const forUser = () => ({
      from: () =>
        chain(() => {
          attempt++;
          return { data: null, error: { code: '23505', message: 'duplicate' } };
        }),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    await expect(svc.create('tok', BID, { name: 'X' })).rejects.toBeInstanceOf(BadRequestException);
    expect(attempt).toBe(3);
  });
});

// ── update ───────────────────────────────────────────────────────────────────

describe('CustomersService.update', () => {
  it('returns updated customer data', async () => {
    const updated = { ...CUSTOMER, name: 'Updated Corp' };
    const forUser = () => ({
      from: () => chain(() => ({ data: updated, error: null })),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    const result = await svc.update('tok', BID, CID, { name: 'Updated Corp' });
    expect(result.name).toBe('Updated Corp');
  });

  it('throws NotFoundException when customer is gone by the time of update', async () => {
    const forUser = () => ({
      from: () => chain(() => ({ data: null, error: null })),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    await expect(svc.update('tok', BID, CID, { name: 'X' })).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── remove ───────────────────────────────────────────────────────────────────

describe('CustomersService.remove', () => {
  it('deletes a customer with no invoices', async () => {
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'customers') return { data: CUSTOMER, error: null };
          if (table === 'invoices') return { data: [], error: null, count: 0 };
          return { data: null, error: null };
        }),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    const result = await svc.remove('tok', BID, CID);
    expect(result).toMatchObject({ id: CID, deleted: true });
  });

  it('throws BadRequestException when the customer has invoices', async () => {
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'customers') return { data: CUSTOMER, error: null };
          if (table === 'invoices') return { data: [], error: null, count: 3 };
          return { data: null, error: null };
        }),
      rpc: () => Promise.resolve({ data: [], error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new CustomersService(supabase);
    await expect(svc.remove('tok', BID, CID)).rejects.toBeInstanceOf(BadRequestException);
  });
});
