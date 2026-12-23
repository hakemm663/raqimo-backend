/** Product and stock figures for the owner, from rows Postgres already keeps correct. Pure, no I/O. */

export interface InsightRow {
  id: string; name: string; name_ar: string | null; parent_id: string | null; variant_label: string | null; collection: string | null;
  unit_price: number | string; cost_price: number | string | null; track_stock: boolean | null; stock_qty: number | string | null;
  low_stock_threshold: number | string | null; times_sold: number | string; total_qty: number | string;
  total_revenue: number | string; last_sold_at: string | null; is_active?: boolean | null;
}
export interface MovementRow { qty_change: number | string; reason: string; created_at: string }

/** The same default the low-stock alert and the products list use. */
export const DEFAULT_REORDER_AT = 5;
const n = (v: unknown) => Number(v ?? 0) || 0;
const round = (v: number) => Math.round(v * 100) / 100;

/** What can be sold: sizes and plain products. A style that has sizes only groups them. */
export function sellable<T extends { id: string; parent_id: string | null }>(rows: T[]): T[] {
  const styles = new Set(rows.map((r) => r.parent_id).filter(Boolean));
  return rows.filter((r) => !styles.has(r.id));
}

export function stockSummary(rows: InsightRow[]) {
  const tracked = sellable(rows).filter((r) => r.track_stock);
  const reorderAt = (r: InsightRow) => (r.low_stock_threshold == null ? DEFAULT_REORDER_AT : n(r.low_stock_threshold));
  const brief = (r: InsightRow) => ({
    id: r.id, name: r.name, name_ar: r.name_ar, variant_label: r.variant_label, stock_qty: n(r.stock_qty), reorder_at: reorderAt(r),
  });
  const out = tracked.filter((r) => n(r.stock_qty) <= 0);
  const low = tracked.filter((r) => n(r.stock_qty) > 0 && n(r.stock_qty) <= reorderAt(r)).sort((a, b) => n(a.stock_qty) - n(b.stock_qty));
  const groups = new Map<string, { collection: string | null; items: number; units: number; saleValue: number }>();
  for (const r of tracked) {
    const g = groups.get(r.collection ?? '') ?? { collection: r.collection, items: 0, units: 0, saleValue: 0 };
    const qty = Math.max(0, n(r.stock_qty));
    g.items += 1; g.units += qty; g.saleValue += qty * n(r.unit_price);
    groups.set(r.collection ?? '', g);
  }
  const inStock = tracked.filter((r) => n(r.stock_qty) > 0);
  return {
    tracked: tracked.length,
    units: round(inStock.reduce((s, r) => s + n(r.stock_qty), 0)),
    saleValue: round(inStock.reduce((s, r) => s + n(r.stock_qty) * n(r.unit_price), 0)),
    // Only what has a cost can be valued at cost; `withoutCost` says how much is missing from the sum.
    costValue: round(inStock.reduce((s, r) => s + n(r.stock_qty) * n(r.cost_price), 0)),
    withoutCost: inStock.filter((r) => r.cost_price == null).length,
    outCount: out.length, lowCount: low.length, okCount: tracked.length - out.length - low.length,
    out: out.slice(0, 8).map(brief), low: low.slice(0, 8).map(brief),
    byCollection: [...groups.values()].map((g) => ({ ...g, units: round(g.units), saleValue: round(g.saleValue) }))
      .sort((a, b) => b.saleValue - a.saleValue || b.items - a.items).slice(0, 8),
  };
}

const cairoDay = (at: string | Date) => new Date(at).toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });

/** Stock in and out per business day (Cairo), every day present so the chart has no gaps. */
export function movementTrend(rows: MovementRow[], days: string[]) {
  const by = new Map(days.map((d) => [d, { date: d, in: 0, out: 0 }]));
  for (const r of rows) {
    const day = by.get(cairoDay(r.created_at));
    if (!day) continue;
    const q = n(r.qty_change);
    if (q > 0) day.in += q; else day.out -= q;
  }
  return [...by.values()].map((d) => ({ ...d, in: round(d.in), out: round(d.out) }));
}
