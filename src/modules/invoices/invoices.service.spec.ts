/**
 * Unit tests for InvoicesService: list, findOne, create, update, void, send,
 * shareLink, recordShare, timeline. DB calls are mocked; this tests TS-layer
 * logic (quota enforcement, date clamping, status guards, mapTimeline).
 */
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { InvoicesService } from './invoices.service';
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

const SENT_INVOICE = {
  id: INV_ID, invoice_number: 'INV-001', status: 'sent', currency: 'EGP',
  issue_date: '2026-01-01', due_date: null, total: 500, amount_paid: 0,
  subtotal: 500, discount_amount: 0, vat_rate: 0, vat_amount: 0, paid_at: null,
  notes: null, public_share_token: 'deadbeef', created_at: '2026-01-01', updated_at: '2026-01-01',
  customer: null, items: [],
};

const DRAFT_INVOICE = { ...SENT_INVOICE, status: 'draft', invoice_number: 'DRAFT-001' };
const VOID_INVOICE  = { ...SENT_INVOICE, status: 'void',  invoice_number: 'VOID-001' };
const PAID_INVOICE  = { ...SENT_INVOICE, status: 'paid',  amount_paid: 500, invoice_number: 'PAID-001' };

/** Build an InvoicesService with controlled DB responses. */
function makeService(opts: {
  invoiceRow?: unknown;        // returned by most findOne calls
  rpcResult?: unknown;         // generic rpc result
  quotaRow?: {                 // invoice_quota result
    plan: string; limit: number | null; remaining: number | null;
    used: number; window_start: string; resets_at: string;
  };
  eventRows?: unknown[];
  insertResult?: unknown;
  updateResult?: unknown;
}) {
  const quota = opts.quotaRow ?? { plan: 'pro', limit: null, remaining: null, used: 5, window_start: '2026-01-01', resets_at: '2026-02-01' };

  const forUser = () => ({
    from: (table: string) =>
      chain(() => {
        if (table === 'invoices') return { data: opts.invoiceRow !== undefined ? opts.invoiceRow : SENT_INVOICE, error: null };
        if (table === 'invoice_events') return { data: opts.eventRows ?? [], error: null };
        if (table === 'invoice_installments') return { data: null, error: null, count: 0 };
        return { data: opts.updateResult ?? opts.invoiceRow ?? SENT_INVOICE, error: null };
      }),
    rpc: (fn: string) => {
      if (fn === 'invoice_quota') return Promise.resolve({ data: quota, error: null });
      return Promise.resolve({ data: opts.rpcResult ?? INV_ID, error: null });
    },
  });
  const supabase = { forUser } as unknown as SupabaseService;
  const notifications = { sendToUser: jest.fn().mockResolvedValue(undefined) } as any;
  const audit = { record: jest.fn() } as any;
  return new InvoicesService(supabase, notifications, audit);
}

// ── findOne ───────────────────────────────────────────────────────────────────

describe('InvoicesService.findOne', () => {
  it('returns a presented invoice with derived fields', async () => {
    const svc = makeService({});
    const result = await svc.findOne('tok', BID, INV_ID);
    expect(result).toMatchObject({ id: INV_ID, balance_due: 500 });
    expect(result).toHaveProperty('can_void');
    expect(result).toHaveProperty('can_edit_items');
    expect(result).toHaveProperty('can_record_payment');
  });

  it('throws NotFoundException when invoice is not found', async () => {
    const svc = makeService({ invoiceRow: null });
    await expect(svc.findOne('tok', BID, INV_ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── list ──────────────────────────────────────────────────────────────────────

describe('InvoicesService.list', () => {
  it('returns paginated invoices with present() applied', async () => {
    const forUser = () => ({
      from: () => chain(() => ({ data: [SENT_INVOICE], error: null, count: 1 })),
      rpc: () => Promise.resolve({ data: null, error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new InvoicesService(supabase, { sendToUser: jest.fn() } as any, { record: jest.fn() } as any);
    const result = await svc.list('tok', BID, {});
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toHaveProperty('balance_due');
    expect(result.pagination).toMatchObject({ limit: 25, offset: 0 });
  });
});

// ── quota ─────────────────────────────────────────────────────────────────────

describe('InvoicesService.quota', () => {
  it('returns the quota from the RPC', async () => {
    const svc = makeService({});
    const result = await svc.quota('tok', BID);
    expect(result).toMatchObject({ plan: 'pro' });
  });
});

// ── create ────────────────────────────────────────────────────────────────────

describe('InvoicesService.create', () => {
  it('creates an invoice and records an audit + notification', async () => {
    const audit = { record: jest.fn() };
    const notifications = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    const svc = makeService({});
    // Override with explicit audit/notifications
    const svcWith = new InvoicesService(
      { forUser: () => ({
        from: () => chain(() => ({ data: SENT_INVOICE, error: null })),
        rpc: (fn: string) => {
          if (fn === 'invoice_quota') return Promise.resolve({ data: { plan: 'pro', limit: null, remaining: null, used: 0, window_start: '2026-01-01', resets_at: '2026-02-01' }, error: null });
          return Promise.resolve({ data: INV_ID, error: null });
        },
      }) } as any,
      notifications as any,
      audit as any,
    );
    const result = await svcWith.create('tok', UID, BID, {
      items: [{ description: 'Service', quantity: 1, unitPrice: 500 }],
    });
    expect(result).toMatchObject({ id: INV_ID });
    expect(audit.record).toHaveBeenCalled();
  });

  it('throws ForbiddenException when free-plan limit is reached', async () => {
    const svc = makeService({
      quotaRow: { plan: 'free', limit: 10, remaining: 0, used: 10, window_start: '2026-01-01', resets_at: '2026-02-01' },
    });
    await expect(
      svc.create('tok', UID, BID, { items: [{ description: 'Item', quantity: 1, unitPrice: 10 }] }),
    ).rejects.toMatchObject({ response: { error: 'free_plan_limit' } });
  });

  it('throws BadRequestException when due_date < issue_date', async () => {
    const svc = makeService({});
    await expect(
      svc.create('tok', UID, BID, {
        issueDate: '2026-06-15',
        dueDate: '2026-06-01',
        items: [{ description: 'Item', quantity: 1, unitPrice: 10 }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

// ── void ──────────────────────────────────────────────────────────────────────

describe('InvoicesService.void', () => {
  it('returns { id, status: "void" } immediately when already void', async () => {
    const svc = makeService({ invoiceRow: VOID_INVOICE });
    const result = await svc.void('tok', UID, BID, INV_ID);
    expect(result).toEqual({ id: INV_ID, status: 'void' });
  });

  it('throws BadRequestException when invoice has payments (amount_paid > 0)', async () => {
    const svc = makeService({ invoiceRow: { ...SENT_INVOICE, amount_paid: 100 } });
    await expect(svc.void('tok', UID, BID, INV_ID))
      .rejects.toMatchObject({ response: { error: 'invoice_has_payments' } });
  });

  it('voids a sent invoice with no payments', async () => {
    const audit = { record: jest.fn() };
    const forUser = () => ({
      from: () => chain(() => ({ data: SENT_INVOICE, error: null })),
      rpc: () => Promise.resolve({ data: null, error: null }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new InvoicesService(supabase, { sendToUser: jest.fn() } as any, audit as any);
    const result = await svc.void('tok', UID, BID, INV_ID);
    expect(result).toEqual({ id: INV_ID, status: 'void' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.void' }));
  });
});

// ── update — status guards ─────────────────────────────────────────────────────

describe('InvoicesService.update — status guards', () => {
  it('throws invoice_void when trying to edit a void invoice', async () => {
    const svc = makeService({ invoiceRow: VOID_INVOICE });
    await expect(svc.update('tok', UID, BID, INV_ID, { notes: 'x' }))
      .rejects.toMatchObject({ response: { error: 'invoice_void' } });
  });

  it('throws invoice_status_managed when setting status=paid directly', async () => {
    const svc = makeService({ invoiceRow: SENT_INVOICE });
    await expect(svc.update('tok', UID, BID, INV_ID, { status: 'paid' }))
      .rejects.toMatchObject({ response: { error: 'invoice_status_managed' } });
  });

  it('throws BadRequestException when updated due_date < issue_date', async () => {
    const svc = makeService({ invoiceRow: SENT_INVOICE });
    await expect(svc.update('tok', UID, BID, INV_ID, { issueDate: '2026-06-15', dueDate: '2026-06-01' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws BadRequestException when items is an empty array', async () => {
    const svc = makeService({ invoiceRow: SENT_INVOICE });
    await expect(svc.update('tok', UID, BID, INV_ID, { items: [] }))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});

// ── shareLink ─────────────────────────────────────────────────────────────────

describe('InvoicesService.shareLink', () => {
  it('returns share URL for a sent invoice', async () => {
    const svc = makeService({ invoiceRow: SENT_INVOICE });
    const result = await svc.shareLink('tok', BID, INV_ID, 'https://app.example.com');
    expect(result.url).toBe('https://app.example.com/i/deadbeef');
    expect(result.token).toBe('deadbeef');
  });

  it('throws BadRequestException for a draft invoice', async () => {
    const svc = makeService({ invoiceRow: DRAFT_INVOICE });
    await expect(svc.shareLink('tok', BID, INV_ID, 'https://example.com'))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws BadRequestException for a void invoice', async () => {
    const svc = makeService({ invoiceRow: VOID_INVOICE });
    await expect(svc.shareLink('tok', BID, INV_ID, 'https://example.com'))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});

// ── send ──────────────────────────────────────────────────────────────────────

describe('InvoicesService.send', () => {
  it('throws BadRequestException for a void invoice', async () => {
    const svc = makeService({ invoiceRow: VOID_INVOICE });
    await expect(svc.send('tok', UID, BID, INV_ID, 'https://example.com'))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not re-send an already-sent invoice (idempotent)', async () => {
    const svc = makeService({ invoiceRow: SENT_INVOICE });
    // No error expected; returns findOne result when no publicBaseUrl provided
    const result = await svc.send('tok', UID, BID, INV_ID, '');
    expect(result).toMatchObject({ id: INV_ID });
  });
});

// ── recordShare ───────────────────────────────────────────────────────────────

describe('InvoicesService.recordShare', () => {
  it('records share and returns { id, channel, recorded: true }', async () => {
    const svc = makeService({ invoiceRow: SENT_INVOICE });
    const result = await svc.recordShare('tok', UID, BID, INV_ID, 'whatsapp');
    expect(result).toMatchObject({ id: INV_ID, channel: 'whatsapp', recorded: true });
  });

  it('throws BadRequestException for draft invoice', async () => {
    const svc = makeService({ invoiceRow: DRAFT_INVOICE });
    await expect(svc.recordShare('tok', UID, BID, INV_ID, 'email'))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});

// ── timeline ──────────────────────────────────────────────────────────────────

describe('InvoicesService.timeline', () => {
  it('returns the RAW events (type + created_at) the clients match on', async () => {
    // The web/mobile clients match milestones on the raw type names and read
    // `created_at`; the timeline must pass the rows through unchanged. Owner
    // previews never reach here (log_invoice_event drops them at write time) and
    // view de-duplication also happens at write time (meta.view_count), so the
    // read is a straight pass-through — no renaming or collapsing.
    const events = [
      { id: '1', type: 'sent', channel: 'manual', created_at: '2026-01-01T10:00:00Z', meta: {} },
      { id: '2', type: 'link_opened', channel: 'web', created_at: '2026-01-02T09:00:00Z', meta: { view_count: 2 } },
      { id: '3', type: 'pdf_downloaded', channel: 'web', created_at: '2026-01-02T10:00:00Z', meta: {} },
      { id: '4', type: 'paid', channel: 'system', created_at: '2026-01-03T12:00:00Z', meta: {} },
    ];
    const svc = makeService({ invoiceRow: SENT_INVOICE, eventRows: events });
    const result = await svc.timeline('tok', BID, INV_ID);
    const types = result.data.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['sent', 'link_opened', 'pdf_downloaded', 'paid']));
    for (const e of result.data as any[]) {
      expect(typeof e.created_at).toBe('string');
    }
    // view_count carried through from the write-time dedup, not recomputed here.
    const opened = result.data.find((e: any) => e.type === 'link_opened') as any;
    expect(opened?.meta?.view_count).toBe(2);
  });
});

// ── present() — derived flags ─────────────────────────────────────────────────

describe('InvoicesService.present — derived capability flags', () => {
  it('can_void=false and can_edit_items=false when invoice is void', async () => {
    const svc = makeService({ invoiceRow: VOID_INVOICE });
    const result = await svc.findOne('tok', BID, INV_ID);
    expect(result.can_void).toBe(false);
    expect(result.can_edit_items).toBe(false);
  });

  it('can_record_payment=false for paid invoice', async () => {
    const svc = makeService({ invoiceRow: PAID_INVOICE });
    const result = await svc.findOne('tok', BID, INV_ID);
    expect(result.can_record_payment).toBe(false);
  });

  it('can_record_payment=false for void invoice', async () => {
    const svc = makeService({ invoiceRow: VOID_INVOICE });
    const result = await svc.findOne('tok', BID, INV_ID);
    expect(result.can_record_payment).toBe(false);
  });

  it('balance_due is clamped to 0 when amount_paid >= total', async () => {
    const svc = makeService({ invoiceRow: PAID_INVOICE });
    const result = await svc.findOne('tok', BID, INV_ID);
    expect(result.balance_due).toBe(0);
  });
});
