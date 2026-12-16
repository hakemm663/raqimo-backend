import { NotFoundException } from '@nestjs/common';
import { ProductsService } from './products.service';
import type { SupabaseService } from '../../supabase/supabase.service';

type Call = [string, unknown[]];
function chain(resolver: (calls: Call[]) => unknown) {
  const calls: Call[] = [];
  const proxy: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          const p = Promise.resolve(resolver(calls));
          return p.then.bind(p);
        }
        if (['maybeSingle', 'single'].includes(prop as string)) return () => Promise.resolve(resolver(calls));
        return (...args: unknown[]) => { calls.push([prop as string, args]); return proxy; };
      },
    },
  );
  return proxy;
}
const byParent = (calls: Call[]) => calls.some(([m, a]) => m === 'eq' && a[0] === 'parent_id');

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
      chain((calls) => {
        if (table === 'products') {
          if (byParent(calls)) return { data: [], error: null };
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

// ── sizes / colours ───────────────────────────────────────────────────────────

describe('ProductsService.createVariants', () => {
  function svc(style: Record<string, unknown>) {
    const inserts: Record<string, unknown[]> = {};
    const updates: unknown[] = [];
    const forUser = () => ({
      from: (table: string) => chain((calls) => {
        const ins = calls.find(([m]) => m === 'insert');
        if (ins) { inserts[table] = ins[1][0] as unknown[]; return { data: (ins[1][0] as any[]).map((r, i) => ({ id: `v${i}`, ...r })), error: null }; }
        const up = calls.find(([m]) => m === 'update');
        if (up) { updates.push(up[1][0]); return { data: null, error: null }; }
        if (table === 'products' && byParent(calls)) return { data: [{ id: 'v0' }, { id: 'v1' }], error: null };
        if (table === 'products' && calls.some(([m]) => m === 'ilike')) return { data: [], error: null };
        return { data: { id: PID, business_id: BID, name: 'Linen shirt', unit: 'piece', unit_price: 600, track_stock: true, stock_qty: 0, ...style }, error: null };
      }),
    });
    return { service: new ProductsService({ forUser } as unknown as SupabaseService), inserts, updates };
  }

  it('creates each size as its own product, records opening stock, and stops the style counting stock', async () => {
    const { service, inserts, updates } = svc({});
    await service.createVariants('t', BID, PID, { variants: [
      { label: 'M', sku: 'LS-M', openingStock: 4 }, { label: 'L', unitPrice: 650 },
    ] });
    expect(inserts.products).toEqual([
      expect.objectContaining({ parent_id: PID, variant_label: 'M', sku: 'LS-M', unit_price: 600, name: 'Linen shirt', track_stock: true }),
      expect.objectContaining({ parent_id: PID, variant_label: 'L', sku: null, unit_price: 650 }),
    ]);
    expect(inserts.stock_movements).toEqual([expect.objectContaining({ product_id: 'v0', qty_change: 4, reason: 'purchase' })]);
    expect(updates).toContainEqual({ track_stock: false });
  });

  it('refuses when the style still holds unsized stock, or a size/barcode is repeated', async () => {
    await expect(svc({ stock_qty: 10 }).service.createVariants('t', BID, PID, { variants: [{ label: 'M' }] }))
      .rejects.toMatchObject({ status: 409 });
    await expect(svc({}).service.createVariants('t', BID, PID, { variants: [{ label: 'M' }, { label: ' m ' }] }))
      .rejects.toMatchObject({ status: 400 });
    await expect(svc({}).service.createVariants('t', BID, PID, { variants: [{ label: 'M', sku: 'X1' }, { label: 'L', sku: 'x1' }] }))
      .rejects.toMatchObject({ status: 400 });
    await expect(svc({ parent_id: 'other' }).service.createVariants('t', BID, PID, { variants: [{ label: 'M' }] }))
      .rejects.toMatchObject({ status: 400 });
  });
});

// ── importRows ────────────────────────────────────────────────────────────────

describe('ProductsService.importRows', () => {
  /** A tiny products table: inserts get ids; a row whose sku is "BAD" fails like a DB error. */
  function importService() {
    let n = 0;
    const inserted: any[] = [];
    const movements: any[] = [];
    const rpcs: { fn: string; args: any }[] = [];
    const forUser = () => ({
      rpc: (fn: string, args: any) => { rpcs.push({ fn, args }); return Promise.resolve({ data: [], error: null }); },
      from: (table: string) => chain((calls) => {
        const ins = calls.find(([m]) => m === 'insert')?.[1][0] as any;
        if (table === 'stock_movements') { movements.push(...(ins ?? [])); return { data: null, error: null }; }
        if (ins) {
          const rows = Array.isArray(ins) ? ins : [ins];
          if (rows.some((r) => r.sku === 'BAD')) return { data: null, error: { code: '23514', message: 'check failed' } };
          const out = rows.map((r) => { const id = `id-${++n}`; inserted.push({ ...r, id }); return { id }; });
          return { data: Array.isArray(ins) ? out : out[0], error: null };
        }
        return { data: [], error: null, count: 0 }; // existing catalogue: empty
      }),
    });
    return { svc: new ProductsService({ forUser } as unknown as SupabaseService), inserted, movements, rpcs };
  }

  it('creates good rows, reports bad ones by row number, and groups sizes', async () => {
    const { svc, inserted, movements } = importService();
    const res = await svc.importRows('tok', BID, { rows: [
      { row: 2, name: 'Cap', price: '120', stock: '4' },
      { row: 3, name: 'Scarf', price: '90', sku: 'BAD' },
      { row: 4, name: '', price: '10' },
      { row: 5, name: 'Linen shirt', price: '450', size: 'S', sku: '111', stock: '2' },
      { row: 6, name: 'Linen shirt', price: '470', size: 'M', sku: '112' },
    ] });
    expect(res.created.map((c) => c.row)).toEqual([2, 5, 6]);
    expect(res.failed.map((f) => [f.row, f.code])).toEqual([[3, 'save_failed'], [4, 'name_missing']]);
    const style = inserted.find((r) => r.name === 'Linen shirt' && !r.parent_id);
    expect(style).toMatchObject({ track_stock: false, unit_price: 450 });
    expect(inserted.filter((r) => r.parent_id === style.id).map((r) => r.variant_label)).toEqual(['S', 'M']);
    expect(movements.map((m) => m.qty_change)).toEqual([4, 2]);
  });

  it('brings pharmacy stock in as batches, and leaves out stock that has already expired', async () => {
    const { svc, inserted, movements, rpcs } = importService();
    const res = await svc.importRows('tok', BID, { rows: [
      { row: 2, name: 'Augmentin 1g', price: '120', stock: '20', batch: 'B-77', expiry: '12/2099', rx: 'yes' },
      { row: 3, name: 'Old syrup', price: '40', stock: '5', expiry: '01/2001' },
    ] });
    expect(inserted.find((r) => r.name === 'Augmentin 1g')).toMatchObject({ rx_only: true, track_batches: true });
    expect(rpcs).toEqual([{ fn: 'batch_receive', args: { p_business: BID, p_items: [
      expect.objectContaining({ qty: 20, expiry: '2099-12-31', batch_no: 'B-77' }),
    ] } }]);
    expect(movements).toEqual([]);
    expect(res.warnings).toEqual([{ row: 3, name: 'Old syrup', code: 'expiry_passed', detail: '2001-01-31' }]);
  });
});

