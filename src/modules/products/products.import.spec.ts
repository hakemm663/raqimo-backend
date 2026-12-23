import { cleanRow, CleanRow, ExistingProduct, parseAmount, parseExpiry, parseYes, planImport } from './products.import';

const ok = (r: Parameters<typeof cleanRow>[0]) => {
  const c = cleanRow(r);
  if ('error' in c) throw new Error(`expected ok, got ${c.error.code}`);
  return c;
};

describe('parseAmount', () => {
  it('reads what shops type', () => {
    expect(parseAmount('1,250.50')).toBe(1250.5);
    expect(parseAmount('EGP 450')).toBe(450);
    expect(parseAmount('٤٥٠ ج.م')).toBe(450);
    expect(parseAmount('۱۲')).toBe(12);
    expect(parseAmount(' ')).toBeNull();
    expect(parseAmount(undefined)).toBeNull();
  });
  it('refuses a cell that is not one number', () => {
    expect(parseAmount('12-15')).toBeNaN();
    expect(parseAmount('free')).toBeNaN();
  });
});

describe('cleanRow', () => {
  it('builds the size/colour label and keeps barcode zeros', () => {
    const { ok: r } = ok({ row: 2, name: ' Linen  shirt ', price: '450', size: 'M', colour: 'Black', sku: '0062210001', stock: '5' });
    expect(r).toMatchObject({ name: 'Linen shirt', price: 450, label: 'M · Black', sku: '0062210001', stock: 5 });
  });
  it('drops a spreadsheet ".0" from a numeric barcode', () => {
    expect(ok({ row: 2, name: 'A', price: '1', sku: '6221234567898.0' }).ok.sku).toBe('6221234567898');
  });
  it('fails a row with no name, a bad price or a bad stock count', () => {
    expect(cleanRow({ row: 3, price: '10' })).toEqual({ error: { row: 3, name: '', code: 'name_missing' } });
    expect(cleanRow({ row: 4, name: 'A', price: '' })).toMatchObject({ error: { code: 'price_invalid' } });
    expect(cleanRow({ row: 5, name: 'A', price: '-3' })).toMatchObject({ error: { code: 'price_invalid' } });
    expect(cleanRow({ row: 6, name: 'A', price: '3', stock: '2.5' })).toMatchObject({ error: { code: 'stock_invalid' } });
  });
  it('keeps the row but warns about a broken photo link or cost', () => {
    const c = ok({ row: 7, name: 'A', price: '3', image: 'https://x.test/a b.jpg', cost: 'n/a' });
    expect(c.ok.imageUrl).toBeNull();
    expect(c.warnings.map((w) => w.code)).toEqual(['cost_invalid', 'image_invalid']);
  });
  it('stores a photo link but leaves a file name for the web to upload', () => {
    expect(ok({ row: 8, name: 'A', price: '3', image: 'https://cdn.test/a.avif' }).ok.imageUrl).toBe('https://cdn.test/a.avif');
    const c = ok({ row: 9, name: 'A', price: '3', image: 'hugo-black.avif' });
    expect(c.ok.imageUrl).toBeNull();
    expect(c.warnings).toEqual([]);
  });
});

const row = (n: number, name: string, extra: Partial<CleanRow> = {}): CleanRow => ({
  row: n, name, nameAr: null, sku: null, price: 100, cost: null, label: null, collection: null, stock: 0, imageUrl: null,
  batchNo: null, expiry: null, rx: false, vat: null, unit: 'piece', ...extra,
});
const have = (p: Partial<ExistingProduct> & { id: string; name: string }): ExistingProduct => ({
  parent_id: null, variant_label: null, sku: null, track_stock: true, stock_qty: 0, is_active: true, ...p,
});

describe('planImport', () => {
  it('makes plain products and groups sizes under one style', () => {
    const plan = planImport([
      row(2, 'Cap'), row(3, 'Linen shirt', { label: 'S' }), row(4, 'linen shirt', { label: 'M' }),
    ], []);
    expect(plan.singles.map((r) => r.row)).toEqual([2]);
    expect(plan.styles).toHaveLength(1);
    expect(plan.styles[0]).toMatchObject({ name: 'Linen shirt', existingId: null });
    expect(plan.styles[0].rows.map((r) => r.label)).toEqual(['S', 'M']);
    expect(plan.failed).toEqual([]);
  });

  it('refuses repeated or already-used barcodes, and keeps going', () => {
    const plan = planImport([
      row(2, 'A', { sku: '111' }), row(3, 'B', { sku: '111' }), row(4, 'C', { sku: 'abc' }), row(5, 'D'),
    ], [have({ id: 'p1', name: 'Old', sku: 'ABC' })]);
    expect(plan.singles.map((r) => r.row)).toEqual([2, 5]);
    expect(plan.failed).toEqual([
      { row: 3, name: 'B', code: 'sku_repeated', detail: '2' },
      { row: 4, name: 'C', code: 'sku_taken', detail: 'Old' },
    ]);
  });

  it('does not duplicate a product that already exists', () => {
    const plan = planImport([row(2, 'cap'), row(3, 'Hat'), row(4, 'Hat')], [have({ id: 'p1', name: 'Cap' })]);
    expect(plan.singles.map((r) => r.row)).toEqual([3]);
    expect(plan.failed.map((f) => [f.row, f.code])).toEqual([[2, 'exists'], [4, 'label_repeated']]);
  });

  it('adds new sizes to an existing style, but not ones it already has', () => {
    const plan = planImport(
      [row(2, 'Tee', { label: 'M' }), row(3, 'Tee', { label: 'L' }), row(4, 'Tee', { label: 'm' }), row(5, 'Tee')],
      [have({ id: 's1', name: 'Tee', track_stock: false }), have({ id: 'v1', name: 'Tee', parent_id: 's1', variant_label: 'M' })],
    );
    expect(plan.styles).toEqual([{ name: 'Tee', existingId: 's1', rows: [expect.objectContaining({ row: 3 })] }]);
    expect(plan.failed.map((f) => [f.row, f.code])).toEqual([[2, 'label_taken'], [4, 'label_taken'], [5, 'needs_label']]);
  });

  it('will not hang sizes on a product still counting stock as one item', () => {
    const plan = planImport([row(2, 'Tee', { label: 'M' })], [have({ id: 's1', name: 'Tee', stock_qty: 9 })]);
    expect(plan.styles).toEqual([]);
    expect(plan.failed).toEqual([{ row: 2, name: 'Tee', code: 'style_has_stock', detail: '9' }]);
  });

  it('ignores archived products when matching names', () => {
    const plan = planImport([row(2, 'Cap')], [have({ id: 'p1', name: 'Cap', is_active: false })]);
    expect(plan.singles).toHaveLength(1);
  });
});

describe('parseExpiry', () => {
  it('reads the ways expiry dates are written', () => {
    expect(parseExpiry('31/03/2027')).toBe('2027-03-31');
    expect(parseExpiry('2027-03-31')).toBe('2027-03-31');
    expect(parseExpiry('٣١/٠٣/٢٠٢٧')).toBe('2027-03-31');
    expect(parseExpiry('03/2027')).toBe('2027-03-31');
    expect(parseExpiry('02/28')).toBe('2028-02-29');
    expect(parseExpiry('2027-11')).toBe('2027-11-30');
    expect(parseExpiry('46477')).toBe('2027-03-31'); // Excel date number
    expect(parseExpiry('2027-03-31T00:00:00')).toBe('2027-03-31');
    expect(parseExpiry('')).toBeNull();
  });
  it('refuses impossible dates', () => {
    expect(parseExpiry('31/02/2027')).toBe('invalid');
    expect(parseExpiry('13/2027')).toBe('invalid');
    expect(parseExpiry('soon')).toBe('invalid');
  });
});

describe('pharmacy rows', () => {
  it('carries batch, expiry and prescription-only', () => {
    expect(ok({ row: 2, name: 'Augmentin 1g', price: '120', batch: 'B-77', expiry: '09/2027', rx: 'نعم' }).ok)
      .toMatchObject({ batchNo: 'B-77', expiry: '2027-09-30', rx: true });
    expect(cleanRow({ row: 3, name: 'A', price: '1', expiry: '32/01/2027' })).toMatchObject({ error: { code: 'expiry_invalid' } });
    expect(parseYes('Yes')).toBe(true);
    expect(parseYes('no')).toBe(false);
  });
});

describe('VAT column', () => {
  const ok = (r: Parameters<typeof cleanRow>[0]) => {
    const c = cleanRow(r);
    if ('error' in c) throw new Error(c.error.code);
    return c.ok;
  };
  it('reads a rate per item; blank means the business rate', () => {
    expect(ok({ row: 2, name: 'Panadol', price: '45', vat: '0' }).vat).toBe(0);
    expect(ok({ row: 3, name: 'Cream', price: '650', vat: '14%' }).vat).toBe(14);
    expect(ok({ row: 4, name: 'Gel', price: '90', vat: '١٤' }).vat).toBe(14);
    expect(ok({ row: 5, name: 'Mask', price: '10' }).vat).toBeNull();
  });
  it('refuses a rate that is not 0–100', () => {
    for (const vat of ['140', '-1', 'abc', '5-14']) {
      const c = cleanRow({ row: 6, name: 'X', price: '1', vat });
      expect('error' in c && c.error.code).toBe('vat_invalid');
    }
  });
});
