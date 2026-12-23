/**
 * Catalogue import (clothes shop, pharmacy, café): the web reads the shop's
 * Excel/CSV sheet into rows of text, and this turns them into products. Every
 * row is judged on its own: a bad row is reported with its sheet row number and
 * the rest still go in.
 *
 * Rows that share a name and carry a size and/or colour become one style with
 * its sizes/colours (each its own product: barcode, price, stock, photo).
 * Pure functions here; the service does the database work.
 */

import { UNITS } from './products.constants';

export interface ImportIssue {
  row: number;
  name: string;
  /** Stable code the web translates; `detail` fills its blanks. */
  code:
    | 'name_missing' | 'name_too_long' | 'price_invalid' | 'stock_invalid' | 'sku_too_long' | 'label_too_long'
    | 'collection_too_long' | 'sku_repeated' | 'sku_taken' | 'exists' | 'needs_label' | 'label_repeated'
    | 'style_has_stock' | 'label_taken' | 'save_failed' | 'expiry_invalid' | 'batch_too_long' | 'vat_invalid'
    // warnings: the row still goes in
    | 'image_invalid' | 'cost_invalid' | 'stock_not_saved' | 'expiry_passed';
  detail?: string;
}

export interface RawRow {
  row: number;
  name?: string; nameAr?: string; sku?: string; price?: string; cost?: string;
  size?: string; colour?: string; collection?: string; stock?: string; image?: string;
  batch?: string; expiry?: string; rx?: string; vat?: string; unit?: string;
}

export interface CleanRow {
  row: number; name: string; nameAr: string | null; sku: string | null; price: number; cost: number | null;
  label: string | null; collection: string | null; stock: number; imageUrl: string | null;
  /** Pharmacy: the stock on this row is one batch expiring on this day (YYYY-MM-DD). */
  batchNo: string | null; expiry: string | null; rx: boolean;
  /** Its own VAT % (e.g. 0 for medicines); null → the business rate. */
  vat: number | null;
  /** Sold per (one of UNITS). */
  unit: string;
}

export interface ExistingProduct {
  id: string; name: string; parent_id: string | null; variant_label: string | null; sku: string | null;
  track_stock: boolean | null; stock_qty: number | string | null; is_active: boolean | null;
}

const ARABIC_DIGITS = /[٠-٩۰-۹]/g;
// U+0660–0669 and U+06F0–06F9 both end in the digit's value.
const toLatin = (s: string) => s.replace(ARABIC_DIGITS, (d) => String(d.charCodeAt(0) & 0xf));
const text = (v: unknown) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());

/** "1,250.50", "EGP 450", "٤٥٠", "450 ج.م" → number; blank → null; nonsense → NaN. */
export function parseAmount(v: unknown): number | null {
  const s = toLatin(text(v)).replace(/٫/g, '.').replace(/[٬,\s]/g, '');
  if (!s) return null;
  const m = s.match(/-?\d+(\.\d+)?/);
  if (!m) return NaN;
  // Anything left besides currency words/symbols means the cell isn't one number ("12-15", "1.2.3").
  const rest = s.replace(m[0], '');
  if (/\d/.test(rest)) return NaN;
  return Number(m[0]);
}

const iso = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d || y < 2000 || y > 2100) return 'invalid';
  return dt.toISOString().slice(0, 10);
};
const lastDay = (y: number, m: number) => (m >= 1 && m <= 12 ? iso(y, m, new Date(Date.UTC(y, m, 0)).getUTCDate()) : 'invalid');
const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

/**
 * An expiry date as shops write it → YYYY-MM-DD. Day first (31/03/2027), ISO
 * (2027-03-31), month/year as printed on packs (03/2027, 03/27 → the month's
 * last day), and Excel's date numbers. Blank → null; anything else → 'invalid'.
 */
export function parseExpiry(v: unknown): string | null {
  const s = toLatin(text(v)).replace(/\s+/g, '').split('T')[0];
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const n = Math.floor(Number(s));
    if (n > 20000 && n < 80000) return new Date(Date.UTC(1899, 11, 30) + n * 86_400_000).toISOString().slice(0, 10);
    return 'invalid';
  }
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/))) return iso(year(m[3]), Number(m[2]), Number(m[1]));
  if ((m = s.match(/^(\d{1,2})[-/.](\d{2}|\d{4})$/))) return lastDay(year(m[2]), Number(m[1]));
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})$/))) return lastDay(Number(m[1]), Number(m[2]));
  return 'invalid';
}

/** "yes", "✓", "1", "نعم", "Rx"… → true. */
export const parseYes = (v: unknown) => /^(y|yes|true|1|x|✓|✔|rx|نعم|ايوه|أيوه|اه|روشتة|بروشتة)$/i.test(toLatin(text(v)));

const UNIT_WORDS: Record<string, string> = {
  pieces: 'piece', pc: 'piece', pcs: 'piece', 'قطعة': 'piece', 'قطعه': 'piece', kilo: 'kg', kilogram: 'kg', 'كيلو': 'kg', 'كجم': 'kg',
  liter: 'litre', 'لتر': 'litre', cartons: 'carton', 'كرتونة': 'carton', 'كرتونه': 'carton', 'كرتون': 'carton', boxes: 'box', 'علبة': 'box', 'صندوق': 'box',
  bags: 'bag', 'شيكارة': 'bag', 'كيس': 'bag', baskets: 'basket', 'سلة': 'basket', 'قفص': 'basket', pallets: 'pallet', 'بالتة': 'pallet', 'باليت': 'pallet',
  tons: 'ton', tonne: 'ton', mt: 'ton', 'طن': 'ton', 'وحدة': 'unit', 'خدمة': 'service', 'ساعة': 'hour', 'يوم': 'day',
};
/** "Carton", "كرتونة", "MT" → a unit Raqimo knows; blank or unknown → piece. */
export function parseUnit(v: unknown): string {
  const s = text(v).toLowerCase();
  if ((UNITS as readonly string[]).includes(s)) return s;
  return UNIT_WORDS[s] ?? 'piece';
}

/** One sheet row → a clean row, or why it can't go in. Warnings don't stop the row. */
export function cleanRow(r: RawRow): { ok: CleanRow; warnings: ImportIssue[] } | { error: ImportIssue } {
  const name = text(r.name);
  const fail = (code: ImportIssue['code'], detail?: string) => ({ error: { row: r.row, name, code, ...(detail ? { detail } : {}) } });
  if (!name) return fail('name_missing');
  if (name.length > 200) return fail('name_too_long');
  const price = parseAmount(r.price);
  if (price == null || !Number.isFinite(price) || price < 0) return fail('price_invalid', text(r.price));
  const stockRaw = parseAmount(r.stock);
  if (stockRaw != null && (!Number.isFinite(stockRaw) || stockRaw < 0 || !Number.isInteger(stockRaw) || stockRaw > 1_000_000)) {
    return fail('stock_invalid', text(r.stock));
  }
  // Barcodes are codes, not numbers: keep leading zeros, drop a stray ".0" from a spreadsheet.
  const sku = toLatin(text(r.sku)).replace(/^(\d+)\.0+$/, '$1');
  if (sku.length > 64) return fail('sku_too_long');
  const label = [text(r.size), text(r.colour)].filter(Boolean).join(' · ');
  if (label.length > 80) return fail('label_too_long');
  const collection = text(r.collection);
  if (collection.length > 80) return fail('collection_too_long');
  const expiry = parseExpiry(r.expiry);
  if (expiry === 'invalid') return fail('expiry_invalid', text(r.expiry));
  const batchNo = text(r.batch);
  if (batchNo.length > 60) return fail('batch_too_long');
  // "14", "14%", "0" — a wrong VAT changes what customers pay, so the row waits for a fix.
  const vatRaw = parseAmount(r.vat);
  if (vatRaw != null && (!Number.isFinite(vatRaw) || vatRaw < 0 || vatRaw > 100)) return fail('vat_invalid', text(r.vat));

  const warnings: ImportIssue[] = [];
  const costRaw = parseAmount(r.cost);
  let cost: number | null = null;
  if (costRaw != null) {
    if (Number.isFinite(costRaw) && costRaw >= 0) cost = Math.round(costRaw * 100) / 100;
    else warnings.push({ row: r.row, name, code: 'cost_invalid', detail: text(r.cost) });
  }
  const image = text(r.image);
  let imageUrl: string | null = null;
  // A link is stored as is; a file name is matched to an uploaded photo by the web, so it isn't a problem here.
  if (/^https?:\/\//i.test(image)) {
    if (image.length <= 1000 && !/\s/.test(image)) imageUrl = image;
    else warnings.push({ row: r.row, name, code: 'image_invalid', detail: image.slice(0, 120) });
  }

  return {
    ok: {
      row: r.row, name, nameAr: text(r.nameAr).slice(0, 200) || null, sku: sku || null,
      price: Math.round(price * 100) / 100, cost, label: label || null, collection: collection || null,
      stock: stockRaw ?? 0, imageUrl, batchNo: batchNo || null, expiry, rx: parseYes(r.rx),
      vat: vatRaw == null ? null : Math.round(vatRaw * 100) / 100, unit: parseUnit(r.unit),
    },
    warnings,
  };
}

export interface StylePlan { name: string; existingId: string | null; rows: CleanRow[] }
export interface ImportPlan { singles: CleanRow[]; styles: StylePlan[]; failed: ImportIssue[] }

const key = (s: string) => s.trim().toLowerCase();

/**
 * Decide what each clean row becomes, against what the business already has:
 * barcodes must be unique (in the sheet and the catalogue), a plain product
 * can't repeat an existing name, and sizes join an existing style only if it
 * isn't counting stock as one item.
 */
export function planImport(rows: CleanRow[], existing: ExistingProduct[]): ImportPlan {
  const failed: ImportIssue[] = [];
  const takenSku = new Map<string, string>();
  for (const p of existing) if (p.sku) takenSku.set(key(p.sku), p.variant_label ? `${p.name} · ${p.variant_label}` : p.name);
  const seenSku = new Map<string, number>();
  const kept: CleanRow[] = [];
  for (const r of rows) {
    if (r.sku) {
      const k = key(r.sku);
      if (seenSku.has(k)) { failed.push({ row: r.row, name: r.name, code: 'sku_repeated', detail: String(seenSku.get(k)) }); continue; }
      seenSku.set(k, r.row);
      if (takenSku.has(k)) { failed.push({ row: r.row, name: r.name, code: 'sku_taken', detail: takenSku.get(k) }); continue; }
    }
    kept.push(r);
  }

  const groups = new Map<string, CleanRow[]>();
  for (const r of kept) groups.set(key(r.name), [...(groups.get(key(r.name)) ?? []), r]);
  const tops = new Map<string, ExistingProduct>();
  for (const p of existing) if (!p.parent_id && p.is_active !== false && !tops.has(key(p.name))) tops.set(key(p.name), p);

  const singles: CleanRow[] = [];
  const styles: StylePlan[] = [];
  for (const [k, group] of groups) {
    const have = tops.get(k);
    const sized = group.some((r) => r.label);
    if (!sized) {
      // Same name twice with no size: the first goes in, the rest are repeats.
      group.forEach((r, i) => {
        if (have) failed.push({ row: r.row, name: r.name, code: 'exists' });
        else if (i > 0) failed.push({ row: r.row, name: r.name, code: 'label_repeated', detail: String(group[0].row) });
        else singles.push(r);
      });
      continue;
    }
    if (have && have.track_stock && Number(have.stock_qty) > 0) {
      for (const r of group) failed.push({ row: r.row, name: r.name, code: 'style_has_stock', detail: String(have.stock_qty) });
      continue;
    }
    const takenLabels = new Set(
      have ? existing.filter((p) => p.parent_id === have.id && p.variant_label).map((p) => key(p.variant_label!)) : [],
    );
    const seenLabel = new Map<string, number>();
    const ok: CleanRow[] = [];
    for (const r of group) {
      if (!r.label) { failed.push({ row: r.row, name: r.name, code: 'needs_label' }); continue; }
      const lk = key(r.label);
      if (takenLabels.has(lk)) { failed.push({ row: r.row, name: r.name, code: 'label_taken', detail: r.label }); continue; }
      if (seenLabel.has(lk)) { failed.push({ row: r.row, name: r.name, code: 'label_repeated', detail: String(seenLabel.get(lk)) }); continue; }
      seenLabel.set(lk, r.row);
      ok.push(r);
    }
    if (ok.length) styles.push({ name: have?.name ?? ok[0].name, existingId: have?.id ?? null, rows: ok });
  }
  return { singles, styles, failed };
}
