import { fetchPhoto, sniffImage } from './product-photo';
import { cleanRow, parseUnit } from './products.import';
import { InsightRow, movementTrend, stockSummary } from './products.stock';

const row = (over: Partial<InsightRow>): InsightRow => ({
  id: 'p', name: 'Mango', name_ar: null, parent_id: null, variant_label: null, collection: 'Fruit', unit_price: 400, cost_price: 300,
  track_stock: true, stock_qty: 10, low_stock_threshold: null, times_sold: 0, total_qty: 0, total_revenue: 0, last_sold_at: null, ...over,
});

describe('stockSummary', () => {
  it('counts sizes, not the style that groups them', () => {
    const s = stockSummary([row({ id: 'style' }), row({ id: 'a', parent_id: 'style', stock_qty: 20 }), row({ id: 'b', parent_id: 'style', stock_qty: 5 })]);
    expect(s).toMatchObject({ tracked: 2, units: 25, saleValue: 10_000, costValue: 7_500, lowCount: 1, okCount: 1 });
  });
  it('separates out of stock from low, and says when a cost is missing', () => {
    const s = stockSummary([row({ id: '1', stock_qty: 0 }), row({ id: '2', stock_qty: 30, low_stock_threshold: 50 }), row({ id: '3', cost_price: null })]);
    expect(s).toMatchObject({ outCount: 1, lowCount: 1, okCount: 1, withoutCost: 1 });
  });
  it('ignores services and items without a stock count', () => {
    expect(stockSummary([row({ track_stock: false })]).tracked).toBe(0);
  });
});

describe('movementTrend', () => {
  it('groups by Cairo day and keeps empty days', () => {
    const t = movementTrend([
      { qty_change: 50, reason: 'purchase', created_at: '2026-12-21T23:30:00Z' }, // already the 22nd in Cairo
      { qty_change: -8, reason: 'sale', created_at: '2026-12-22T10:00:00Z' },
    ], ['2026-12-21', '2026-12-22']);
    expect(t).toEqual([{ date: '2026-12-21', in: 0, out: 0 }, { date: '2026-12-22', in: 50, out: 8 }]);
  });
});

describe('units in a sheet', () => {
  it('reads English, Arabic and trade words; unknown means piece', () => {
    expect(['Carton', 'كرتونة', 'MT', 'طن', '', 'dozen'].map(parseUnit)).toEqual(['carton', 'carton', 'ton', 'ton', 'piece', 'piece']);
    expect(cleanRow({ row: 2, name: 'Mango', price: '400', unit: 'carton' })).toMatchObject({ ok: { unit: 'carton' } });
  });
});

describe('fetchPhoto', () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
  const answer = (over: object) => jest.fn().mockResolvedValue({ url: '', status: 200, contentType: 'image/jpeg', body: '', bytes: jpg, truncated: false, ...over });
  it('opens an http link over https and trusts the bytes, not the header', async () => {
    const f = answer({ contentType: 'text/html' });
    await expect(fetchPhoto('http://shop.example/a.jpg', f)).resolves.toMatchObject({ type: 'image/jpeg' });
    expect(f.mock.calls[0][0]).toBe('https://shop.example/a.jpg');
  });
  it('refuses a page dressed as a photo, a missing one and one that is too big', async () => {
    await expect(fetchPhoto('https://x.example/a', answer({ bytes: Buffer.from('<html><script>alert(1)</script>') }))).rejects.toMatchObject({ code: 'photo_type' });
    await expect(fetchPhoto('https://x.example/a', answer({ status: 404 }))).rejects.toMatchObject({ code: 'photo_not_found' });
    await expect(fetchPhoto('https://x.example/a', answer({ truncated: true }))).rejects.toMatchObject({ code: 'photo_big' });
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
  });
});
