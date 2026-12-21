import { vatInclusiveLines } from './vat-inclusive';

// Mirrors the DB: vat = round(base × rate / 100, 2); a 0%-VAT line adds to the base but not to the VAT.
const dbTotal = (lines: ReturnType<typeof vatInclusiveLines>, rate: number) => {
  const taxedC = lines.filter((l) => l.vatRate !== 0).reduce((s, l) => s + Math.round(l.unitPrice * 100), 0);
  const freeC = lines.filter((l) => l.vatRate === 0).reduce((s, l) => s + Math.round(l.unitPrice * 100), 0);
  return (taxedC + freeC + Math.round((taxedC * rate) / 100)) / 100;
};

describe('vatInclusiveLines — invoice total equals the deal value', () => {
  it('5,000 at 14% (no exact base) → base + a 0.01 rounding line at 0%', () => {
    const lines = vatInclusiveLines('Website', 5000, 14);
    expect(lines).toEqual([
      { description: 'Website', quantity: 1, unitPrice: 4385.96 },
      { description: 'Rounding', descriptionAr: 'تقريب', quantity: 1, unitPrice: 0.01, vatRate: 0 },
    ]);
    expect(dbTotal(lines, 14)).toBe(5000);
  });

  it('1,140 at 14% is exact with one line (base 1,000)', () => {
    expect(vatInclusiveLines('Logo', 1140, 14)).toEqual([{ description: 'Logo', quantity: 1, unitPrice: 1000 }]);
  });

  it('0% VAT keeps the value as the price', () => {
    expect(vatInclusiveLines('Consulting', 5000, 0)).toEqual([{ description: 'Consulting', quantity: 1, unitPrice: 5000 }]);
  });

  it('every value from 1.00 to 3,000.00 (step 0.37) at 14% and 5% totals exactly', () => {
    for (const rate of [14, 5]) {
      for (let c = 100; c <= 300_000; c += 37) {
        const v = c / 100;
        expect(dbTotal(vatInclusiveLines('x', v, rate), rate)).toBe(v);
      }
    }
  });
});
