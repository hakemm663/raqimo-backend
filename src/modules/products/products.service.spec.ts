import { NotFoundException } from '@nestjs/common';
import { ProductsService } from './products.service';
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
const PID = 'pppppppp-pppp-4ppp-pppp-pppppppppppp';

const PRODUCT = { id: PID, name: 'Widget', business_id: BID, is_active: true, unit_price: '100', cost_price: '60', times_sold: 5, total_qty: 10, total_revenue: '500', last_sold_at: '2026-09-01' };

function makeService(opts: {
  productRow?: unknown;
  itemCount?: number;
  listRows?: unknown[];
  insightRows?: unknown[];
}) {
  const forUser = () => ({
    from: (table: string) =>
      chain(() => {
        if (table === 'products') {
          if (opts.listRows) return { data: opts.listRows, error: null, count: opts.listRows.length };
          if (opts.insightRows) return { data: opts.insightRows, error: null };
          return { data: opts.productRow !== undefined ? opts.productRow : PRODUCT, error: null };
        }
        if (table === 'invoice_items') return { data: [], error: null, count: opts.itemCount ?? 0 };
        return { data: null, error: null };
      }),
  });
  const supabase = { forUser } as unknown as SupabaseService;
  return new ProductsService(supabase);
}

// ── findOne ───────────────────────────────────────────────────────────────────

describe('ProductsService.findOne', () => {
  it('returns the product when found', async () => {
    const svc = makeService({});
    const result = await svc.findOne('tok', BID, PID);
    expect(result).toMatchObject({ id: PID, name: 'Widget' });
  });

  it('throws NotFoundException when product is not found', async () => {
    const svc = makeService({ productRow: null });
    await expect(svc.findOne('tok', BID, PID)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── list ──────────────────────────────────────────────────────────────────────

describe('ProductsService.list', () => {
  it('returns paginated products', async () => {
    const svc = makeService({ listRows: [PRODUCT] });
    const result = await svc.list('tok', BID, {});
    expect(result.data).toHaveLength(1);
    expect(result.pagination).toMatchObject({ total: 1, limit: 50, offset: 0 });
  });

  it('respects custom limit and offset', async () => {
    const svc = makeService({ listRows: [] });
    const result = await svc.list('tok', BID, { limit: 10, offset: 20 });
    expect(result.pagination).toMatchObject({ limit: 10, offset: 20 });
  });
});

// ── create ────────────────────────────────────────────────────────────────────

describe('ProductsService.create', () => {
  it('inserts and returns the new product', async () => {
    const svc = makeService({});
    const result = await svc.create('tok', BID, { name: 'Widget', unitPrice: 100 });
    expect(result).toMatchObject({ id: PID });
  });
});

// ── update ────────────────────────────────────────────────────────────────────

describe('ProductsService.update', () => {
  it('calls findOne first then returns updated product', async () => {
    const updated = { ...PRODUCT, name: 'Super Widget' };
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'products') return { data: updated, error: null };
          return { data: null, error: null };
        }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new ProductsService(supabase);
    const result = await svc.update('tok', BID, PID, { name: 'Super Widget' });
    expect(result.name).toBe('Super Widget');
  });

  it('throws NotFoundException when product disappears between findOne and update', async () => {
    let callCount = 0;
    const forUser = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'products') {
            callCount++;
            // First call (findOne): found. Second call (update result): null.
            return callCount === 1 ? { data: PRODUCT, error: null } : { data: null, error: null };
          }
          return { data: null, error: null };
        }),
    });
    const supabase = { forUser } as unknown as SupabaseService;
    const svc = new ProductsService(supabase);
    await expect(svc.update('tok', BID, PID, { name: 'X' })).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── remove ────────────────────────────────────────────────────────────────────

describe('ProductsService.remove', () => {
  it('deletes a product with no invoice items', async () => {
    const svc = makeService({ itemCount: 0 });
    const result = await svc.remove('tok', BID, PID);
    expect(result).toMatchObject({ id: PID, deleted: true, archived: false });
  });

  it('archives (soft-deletes) a product that appears on invoices', async () => {
    const svc = makeService({ itemCount: 3 });
    const result = await svc.remove('tok', BID, PID);
    expect(result).toMatchObject({ id: PID, deleted: false, archived: true });
  });
});

// ── insights ─────────────────────────────────────────────────────────────────

describe('ProductsService.insights', () => {
  it('computes bestSellers, marginLeaders and slowMovers', async () => {
    const rows = [
      { id: 'p1', name: 'A', name_ar: null, unit: 'pc', unit_price: '100', cost_price: '60', times_sold: 10, total_qty: 20, total_revenue: '1000', last_sold_at: '2026-09-01' },
      { id: 'p2', name: 'B', name_ar: null, unit: 'pc', unit_price: '50', cost_price: '10', times_sold: 5, total_qty: 5, total_revenue: '250', last_sold_at: '2025-01-01' }, // slow mover
      { id: 'p3', name: 'C', name_ar: null, unit: 'pc', unit_price: '200', cost_price: null, times_sold: 0, total_qty: 0, total_revenue: '0', last_sold_at: null },
    ];
    const svc = makeService({ insightRows: rows });
    const result = await svc.insights('tok', BID);
    expect(result.totals.products).toBe(3);
    expect(result.totals.sold).toBe(2); // p1 + p2
    expect(result.bestSellers[0].id).toBe('p1');
    // p2 was not sold recently → slow mover
    expect(result.slowMovers.some((p: any) => p.id === 'p2')).toBe(true);
    // p3 has no cost_price → missingCost
    expect(result.missingCost).toHaveLength(0); // p3 has times_sold=0, excluded
  });

  it('marks missingCost products correctly', async () => {
    const rows = [
      { id: 'p1', name: 'A', unit_price: '100', cost_price: null, times_sold: 3, total_qty: 3, total_revenue: '300', last_sold_at: '2026-09-01' },
    ];
    const svc = makeService({ insightRows: rows });
    const result = await svc.insights('tok', BID);
    expect(result.missingCost).toHaveLength(1);
    expect(result.missingCost[0].id).toBe('p1');
  });
});

// ── barcode / stock settings ─────────────────────────────────────────────────

describe('ProductsService — barcode and stock settings', () => {
  /** Records the row written; `taken` is what the duplicate-code lookup finds. */
  function recorder(taken: unknown[]) {
    const writes: Record<string, unknown>[] = [];
    const filters: string[] = [];
    const q: any = {
      select: () => q, eq: (c: string, v: unknown) => { filters.push(`${c}=${v}`); return q; },
      ilike: (c: string, v: unknown) => { filters.push(`${c}~${v}`); return q; }, neq: (c: string, v: unknown) => { filters.push(`${c}!=${v}`); return q; },
      limit: () => Promise.resolve({ data: taken, error: null }),
      insert: (row: Record<string, unknown>) => { writes.push(row); return q; },
      single: () => Promise.resolve({ data: { id: PID, ...writes[0] }, error: null }),
    };
    const svc = new ProductsService({ forUser: () => ({ from: () => q }) } as unknown as SupabaseService);
    return { svc, writes, filters };
  }

  it('maps the barcode and stock settings to their columns', async () => {
    const { svc, writes, filters } = recorder([]);
    await svc.create('tok', BID, { name: 'Tee', unitPrice: 450, sku: '6221234567890', trackStock: true, lowStockThreshold: 3, allowNegativeStock: false });
    expect(writes[0]).toMatchObject({ sku: '6221234567890', track_stock: true, low_stock_threshold: 3, allow_negative_stock: false, business_id: BID });
    expect(filters).toContain('sku~6221234567890');
  });

  it('refuses a code another product of the business already uses', async () => {
    const { svc, writes } = recorder([{ id: 'other', name: 'Polo' }]);
    await expect(svc.create('tok', BID, { name: 'Tee', unitPrice: 450, sku: 'ABC_1' })).rejects.toThrow('Polo already uses the code ABC_1.');
    expect(writes).toHaveLength(0);
  });

  it('stores an empty code as no code', async () => {
    const { svc, writes } = recorder([]);
    await svc.create('tok', BID, { name: 'Tee', unitPrice: 450, sku: '' });
    expect(writes[0].sku).toBeNull();
  });
});
