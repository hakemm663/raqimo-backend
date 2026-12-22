/**
 * A deal's value is the final price the customer pays (owner decision, 2026-12-21): its invoice must total exactly
 * that, VAT included. The database computes VAT once on the invoice base — vat = round(base × rate / 100, 2),
 * total = base + vat (migration 20270101001200_line_vat) — so we pick the base, in whole piastres, whose total is the
 * deal value. For some values no base works (e.g. 5,000 at 14%: 4,385.96 → 4,999.99, 4,385.97 → 5,000.01); then the
 * base for value − 0.01 plus a 0.01 rounding line at 0% VAT makes it exact.
 */
export interface DealLine { description: string; descriptionAr?: string; quantity: number; unitPrice: number; vatRate?: number }

/** round-half-up of a / b for non-negative integers (matches Postgres numeric round for positive values). */
const divRound = (a: number, b: number) => Math.floor((2 * a + b) / (2 * b));

export function vatInclusiveLines(description: string, value: number, ratePct: number): DealLine[] {
  const valueC = Math.round(value * 100);
  const r100 = Math.round(Math.max(0, Math.min(100, ratePct || 0)) * 100); // rate in hundredths of a percent
  if (r100 === 0 || valueC <= 0) return [{ description, quantity: 1, unitPrice: valueC / 100 }];
  const totalC = (baseC: number) => baseC + divRound(baseC * r100, 10_000);
  const guess = divRound(valueC * 10_000, 10_000 + r100);
  for (const d of [0, -1, 1, -2, 2]) {
    if (totalC(guess + d) === valueC) return [{ description, quantity: 1, unitPrice: (guess + d) / 100 }];
  }
  for (const d of [0, -1, 1, -2, 2]) {
    if (totalC(guess + d) === valueC - 1) {
      return [
        { description, quantity: 1, unitPrice: (guess + d) / 100 },
        { description: 'Rounding', descriptionAr: 'تقريب', quantity: 1, unitPrice: 0.01, vatRate: 0 },
      ];
    }
  }
  return [{ description, quantity: 1, unitPrice: guess / 100 }]; // unreachable for rates ≤ 100%
}
